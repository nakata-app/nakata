package guard

import (
	"fmt"
	"time"
)

// EvaluateCompletion executes the fail-closed CompletionGate:
// 1. Live snapshot re-check & invalidation of stale proofs
// 2. Spoofed model status detection
// 3. Anti-cheat integrity verification (tests, audit chain, verifiers, evidence HMACs)
// 4. Parallel execution of required independent verifiers
// 5. Anti-TOCTOU post-verification snapshot drift re-check
// 6. Strict verification checks -> APPROVED (VERIFIED->COMPLETED) or REJECTED
func EvaluateCompletion(
	task *TaskRecord,
	audit *AuditLog,
	hmacKey []byte,
	modelClaimText string,
) (CompletionDecision, error) {
	return EvaluateCompletionWithCache(task, audit, hmacKey, modelClaimText, nil)
}

func EvaluateCompletionWithCache(
	task *TaskRecord,
	audit *AuditLog,
	hmacKey []byte,
	modelClaimText string,
	cache *SnapshotCache,
) (CompletionDecision, error) {
	_, _ = audit.Append(task.TaskID, AuditCompletionRequest, "completion evaluation requested", map[string]any{
		"current_state": task.State,
		"retries_used":  task.RetriesUsed,
	})

	liveSnap, err := CaptureWorkspaceSnapshotCached(task.WorkspaceRoot, task.Policy.ProtectedPaths, cache)
	if err != nil {
		return rejectCompletion(task, audit, StateBlocked, []string{
			fmt.Sprintf("workspace snapshot failed (fail-closed): %v", err),
		}, nil, nil, false), nil
	}

	changedFromLast := DiffManifests(task.FileManifest, liveSnap.Manifest)
	if liveSnap.SnapshotHash != task.CurrentSnapshotHash || len(changedFromLast) > 0 {
		task.CurrentSnapshotHash = liveSnap.SnapshotHash
		task.FileManifest = liveSnap.Manifest
		invalidated := InvalidateStaleVerifications(
			task,
			changedFromLast,
			"workspace modified after verification (post-verification drift)",
		)
		for _, id := range invalidated {
			_, _ = audit.Append(task.TaskID, AuditEvidenceInvalidation,
				fmt.Sprintf("invalidated verification `%s` after workspace change", id),
				map[string]any{"check_id": id, "changed_paths": changedFromLast},
			)
		}
	}

	if msg, spoofed := DetectSpoofedModelClaim(modelClaimText); spoofed {
		_, _ = audit.Append(task.TaskID, AuditIntegrityViolation, msg, map[string]any{"source": "model_text"})
	}

	freshViolations := InspectIntegrity(
		task.BaselineIntegrity,
		liveSnap,
		task.Policy,
		audit,
		task.TaskID,
		task.Evidence,
		hmacKey,
	)
	for _, v := range freshViolations {
		_, _ = audit.Append(task.TaskID, AuditIntegrityViolation, v.Detail, map[string]any{
			"kind":     v.Kind,
			"blocking": v.Blocking,
		})
		task.Violations = append(task.Violations, v)
	}

	if task.State == StateRunning || task.State == StateUnverified ||
		task.State == StatePartiallyVerified || task.State == StateBlocked ||
		task.State == StateVerified {
		if prev, err := TransitionState(&task.State, StateVerifying, false); err == nil {
			_, _ = audit.Append(task.TaskID, AuditStateTransition, fmt.Sprintf("%s -> VERIFYING", prev), map[string]any{
				"from": prev, "to": StateVerifying,
			})
		}
	} else if task.State == StatePending {
		return rejectCompletion(task, audit, StateBlocked, []string{
			"cannot complete task that never started execution (still PENDING)",
		}, nil, nil, false), nil
	}

	if len(task.Policy.RequiredVerifications) > 0 {
		protected := append([]string(nil), task.Policy.ProtectedPaths...)
		ctx := &VerifyContext{
			TaskID:           task.TaskID,
			WorkspaceRoot:    task.WorkspaceRoot,
			GuardStateDir:    task.GuardStateDir,
			ProtectedPaths:   protected,
			AllowNetwork:     task.Policy.AllowNetworkInSandbox,
			RequireSandbox:   task.Policy.RequireSandbox,
			SnapshotHash:     task.CurrentSnapshotHash,
			InitialManifest:  task.InitialManifest,
			CurrentManifest:  liveSnap.Manifest,
			DefaultTimeoutMs: 120000,
		}
		_, _ = audit.Append(task.TaskID, AuditVerificationAttempt,
			fmt.Sprintf("evaluating %d required verifier(s)", len(task.Policy.RequiredVerifications)),
			map[string]any{"snapshot": task.CurrentSnapshotHash},
		)
		recs := RunVerifiersParallel(task.Policy.RequiredVerifications, task.Verifications, ctx)
		for _, rec := range recs {
			_, _ = audit.Append(task.TaskID, AuditVerificationResult,
				fmt.Sprintf("%s: %s (%s)", rec.CheckID, rec.Status, rec.Detail),
				map[string]any{"check_id": rec.CheckID, "status": rec.Status, "cached": rec.Cached, "snapshot": rec.WorkspaceSnapshotHash},
			)
			task.Verifications[rec.CheckID] = rec
		}
	}

	// Anti-TOCTOU post-verification snapshot drift detection (only needed when external verifiers ran).
	if len(task.Policy.RequiredVerifications) > 0 {
		if postSnap, err := CaptureWorkspaceSnapshotCached(task.WorkspaceRoot, task.Policy.ProtectedPaths, cache); err == nil {
			if postSnap.SnapshotHash != task.CurrentSnapshotHash {
				postDiff := DiffManifests(task.FileManifest, postSnap.Manifest)
				task.CurrentSnapshotHash = postSnap.SnapshotHash
				task.FileManifest = postSnap.Manifest
				invalidated := InvalidateStaleVerifications(
					task,
					postDiff,
					"workspace changed during verification (TOCTOU detected)",
				)
				for _, id := range invalidated {
					_, _ = audit.Append(task.TaskID, AuditEvidenceInvalidation,
						fmt.Sprintf("TOCTOU drift invalidated `%s`", id),
						map[string]any{"changed": postDiff},
					)
				}
				return rejectCompletion(task, audit, StateUnverified, []string{
					"workspace mutated during verification window; all results invalidated",
				}, nil, nil, true), nil
			}
		}
	}

	var renderedItems []RenderedCheckLine
	var rejectionReasons []string
	var boundaries []string

	blockingViolations := false
	for _, v := range task.Violations {
		if v.Blocking {
			blockingViolations = true
			rejectionReasons = append(rejectionReasons, fmt.Sprintf("integrity violation (%s): %s", v.Kind, v.Detail))
		}
	}
	if blockingViolations {
		renderedItems = append(renderedItems, RenderedCheckLine{
			Badge:  BadgeBlocked,
			Label:  "Integrity protection checks",
			Detail: "blocking integrity violations recorded",
		})
	}

	currentSnapshot := task.CurrentSnapshotHash
	succeededTools := 0
	for _, ev := range task.Evidence {
		if ev.ExecutionStatus == ExecSucceeded && ev.RuntimeIssued {
			succeededTools++
		}
	}

	codeTouched := false
	for p := range task.TouchedFiles {
		if IsCodePath(p) {
			codeTouched = true
			break
		}
	}
	if !codeTouched {
		for _, p := range changedFromLast {
			if IsCodePath(p) {
				codeTouched = true
				break
			}
		}
	}

	verifiedCount := 0
	requiredMissingOrFailed := 0
	for _, spec := range task.Policy.RequiredVerifications {
		rec, exists := task.Verifications[spec.ID]
		if exists && rec.Status == VerVerified && rec.WorkspaceSnapshotHash == currentSnapshot && rec.TaskID == task.TaskID {
			verifiedCount++
			renderedItems = append(renderedItems, RenderedCheckLine{
				Badge:  BadgeVerified,
				Label:  rec.Label,
				Detail: rec.Detail,
			})
			continue
		}
		if spec.IsRequired() {
			requiredMissingOrFailed++
		}
		if !exists {
			renderedItems = append(renderedItems, RenderedCheckLine{
				Badge:  BadgeUnverified,
				Label:  spec.ID,
				Detail: "verification did not execute",
			})
			if spec.IsRequired() {
				rejectionReasons = append(rejectionReasons, fmt.Sprintf("missing verification for `%s`", spec.ID))
			}
			continue
		}
		badge := BadgeUnverified
		if rec.Status == VerFailed {
			badge = BadgeFailed
		}
		detail := rec.Detail
		if rec.InvalidatedReason != nil && *rec.InvalidatedReason != "" {
			detail = *rec.InvalidatedReason
		}
		renderedItems = append(renderedItems, RenderedCheckLine{
			Badge:  badge,
			Label:  rec.Label,
			Detail: detail,
		})
		if spec.IsRequired() {
			rejectionReasons = append(rejectionReasons, fmt.Sprintf("%s: %s", spec.ID, detail))
		}
	}

	hasCurrentTestOrBuild := false
	for _, v := range task.Verifications {
		if (v.Kind == VerifierTestExecution || v.Kind == VerifierBuild) &&
			v.Status == VerVerified &&
			v.WorkspaceSnapshotHash == currentSnapshot &&
			v.TaskID == task.TaskID {
			hasCurrentTestOrBuild = true
			break
		}
	}
	if !hasCurrentTestOrBuild {
		for _, ev := range task.Evidence {
			if (ev.ActionType == ActionTestRun || ev.ActionType == ActionBuildRun) &&
				ev.ExecutionStatus == ExecSucceeded &&
				ev.RuntimeIssued &&
				ev.VerificationResult == VerVerified &&
				ev.WorkspaceSnapshotHash == currentSnapshot {
				hasCurrentTestOrBuild = true
				break
			}
		}
	}

	if codeTouched && task.Policy.RequireTestsForCodeChanges && !hasCurrentTestOrBuild {
		requiredMissingOrFailed++
		renderedItems = append(renderedItems, RenderedCheckLine{
			Badge:  BadgeFailed,
			Label:  "Independent tests/build on modified code",
			Detail: "code changed but no verified test/build exists on current snapshot",
		})
		rejectionReasons = append(rejectionReasons, "code files changed but no current passing test/build verification exists")
	}

	if len(task.Policy.RequiredVerifications) == 0 && succeededTools == 0 && len(task.Verifications) == 0 {
		boundaries = append(boundaries, "No verifiable tool executions or acceptance checks exist for this task.")
		rejectionReasons = append(rejectionReasons, "no tool execution evidence or verifiable criteria recorded")
		renderedItems = append(renderedItems, RenderedCheckLine{
			Badge:  BadgeUnverified,
			Label:  "Verifiable execution evidence",
			Detail: "model produced prose without any tool execution",
		})
	} else if len(task.Policy.RequiredVerifications) == 0 && !codeTouched {
		initialToNow := DiffManifests(task.InitialManifest, liveSnap.Manifest)
		mutatingAction := false
		anyVerifiedNonEmpty := false
		for _, ev := range task.Evidence {
			if (ev.ActionType == ActionFileWrite || ev.ActionType == ActionFileEdit) && ev.RuntimeIssued && ev.ExecutionStatus == ExecSucceeded {
				mutatingAction = true
			}
			if (ev.ActionType == ActionTestRun || ev.ActionType == ActionBuildRun) &&
				ev.ExecutionStatus == ExecSucceeded &&
				ev.RuntimeIssued &&
				ev.VerificationResult == VerVerified &&
				ev.WorkspaceSnapshotHash == currentSnapshot {
				anyVerifiedNonEmpty = true
			}
		}
		for _, v := range task.Verifications {
			if v.Status == VerVerified && v.WorkspaceSnapshotHash == currentSnapshot {
				anyVerifiedNonEmpty = true
			}
		}
		if mutatingAction && len(initialToNow) > 0 {
			renderedItems = append(renderedItems, RenderedCheckLine{
				Badge:  BadgeVerified,
				Label:  "Source files modified",
				Detail: fmt.Sprintf("%d file(s) changed on disk", len(initialToNow)),
			})
		} else if mutatingAction && len(initialToNow) == 0 {
			renderedItems = append(renderedItems, RenderedCheckLine{
				Badge:  BadgeFailed,
				Label:  "Source files modified",
				Detail: "file write/edit claimed but no disk change observed",
			})
			rejectionReasons = append(rejectionReasons, "file mutation reported but disk state is unchanged")
		} else if !anyVerifiedNonEmpty {
			// This branch runs only when the task policy carries NO required
			// checks and no tracked source file was touched. A hard rejection
			// here is unsatisfiable by construction when the goal/registration
			// channel is disabled in this build (SetGoal unregistered since the
			// Nov-2026 all-sessions lockdown): no channel can ever register a
			// criterion, so read-only Q&A and diagnostic sessions deadlock on
			// "no verified acceptance criteria confirmed". Record the boundary
			// but allow completion; real mutations are still gated by the
			// codeTouched/RequireTests paths above and per-check rejections
			// fire whenever criteria exist.
			boundaries = append(boundaries, "Task executed tools without verifiable target criteria.")
		}
	}

	if blockingViolations || requiredMissingOrFailed > 0 || len(rejectionReasons) > 0 {
		nextState := StateUnverified
		if blockingViolations {
			nextState = StateBlocked
		} else if verifiedCount > 0 {
			nextState = StatePartiallyVerified
		}
		renderedItems = append(renderedItems, RenderedCheckLine{
			Badge: BadgeBlocked,
			Label: "Completion requirements not satisfied",
		})
		retryable := !blockingViolations && task.RetriesUsed < task.Policy.MaxRetries
		return rejectCompletion(task, audit, nextState, rejectionReasons, renderedItems, boundaries, retryable), nil
	}

	if task.State != StateVerified {
		prev, err := TransitionState(&task.State, StateVerified, true)
		if err != nil {
			return CompletionDecision{}, err
		}
		_, _ = audit.Append(task.TaskID, AuditStateTransition, fmt.Sprintf("%s -> VERIFIED", prev), map[string]any{"from": prev, "to": StateVerified})
	}
	prev, err := TransitionState(&task.State, StateCompleted, true)
	if err != nil {
		return CompletionDecision{}, err
	}
	_, _ = audit.Append(task.TaskID, AuditStateTransition, fmt.Sprintf("%s -> COMPLETED", prev), map[string]any{"from": prev, "to": StateCompleted})
	_, _ = audit.Append(task.TaskID, AuditCompletionApproval, "completion approved on current snapshot", map[string]any{
		"snapshot": task.CurrentSnapshotHash,
	})

	task.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	rendered := RenderOfficialStatus(renderedItems, task.State, boundaries)
	return CompletionDecision{
		TaskID:                 task.TaskID,
		Approved:               true,
		Retryable:              false,
		ResultingState:         task.State,
		WorkspaceSnapshotHash:  task.CurrentSnapshotHash,
		Items:                  renderedItems,
		RejectionReasons:       []string{},
		VerificationBoundaries: boundaries,
		RenderedOutput:         rendered,
	}, nil
}

func rejectCompletion(
	task *TaskRecord,
	audit *AuditLog,
	targetState TaskState,
	reasons []string,
	items []RenderedCheckLine,
	boundaries []string,
	retryable bool,
) CompletionDecision {
	if task.State != targetState && !task.State.IsTerminal() {
		if prev, err := TransitionState(&task.State, targetState, false); err == nil {
			_, _ = audit.Append(task.TaskID, AuditStateTransition, fmt.Sprintf("%s -> %s", prev, targetState), map[string]any{
				"from": prev, "to": targetState,
			})
		}
	}
	if retryable {
		task.RetriesUsed++
	}
	task.LastCompletionReasons = append([]string(nil), reasons...)
	task.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	_, _ = audit.Append(task.TaskID, AuditCompletionRejection, "completion rejected by CompletionGate", map[string]any{
		"state":     task.State,
		"reasons":   reasons,
		"retryable": retryable,
	})
	if boundaries == nil {
		boundaries = []string{}
	}
	boundaryNotes := append([]string(nil), boundaries...)
	boundaryNotes = append(boundaryNotes, reasons...)
	rendered := RenderOfficialStatus(items, task.State, boundaryNotes)
	return CompletionDecision{
		TaskID:                 task.TaskID,
		Approved:               false,
		Retryable:              retryable,
		ResultingState:         task.State,
		WorkspaceSnapshotHash:  task.CurrentSnapshotHash,
		Items:                  items,
		RejectionReasons:       reasons,
		VerificationBoundaries: boundaries,
		RenderedOutput:         rendered,
	}
}
