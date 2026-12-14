package guard

import "fmt"

// CanTransition enforces the deterministic state machine edges.
// Terminal states (COMPLETED, CANCELLED, FAILED) have zero outgoing transitions,
// and COMPLETED is reachable exclusively from VERIFIED with all mandatory checks satisfied.
func CanTransition(from, to TaskState, allRequiredVerified bool) error {
	if from == to {
		return nil
	}
	if from.IsTerminal() {
		return fmt.Errorf("illegal transition %s -> %s: terminal state has no outgoing transitions", from, to)
	}

	allowed := false
	switch from {
	case StatePending:
		allowed = to == StateRunning || to == StateCancelled
	case StateRunning:
		allowed = to == StateVerifying || to == StateBlocked || to == StateFailed || to == StateCancelled || to == StateUnverified
	case StateVerifying:
		allowed = to == StateVerified || to == StatePartiallyVerified || to == StateUnverified || to == StateFailed || to == StateBlocked
	case StateVerified:
		if to == StateCompleted {
			if !allRequiredVerified {
				return fmt.Errorf("illegal transition VERIFIED -> COMPLETED: mandatory verifications missing on current snapshot")
			}
			allowed = true
		} else {
			allowed = to == StateUnverified || to == StateFailed || to == StateVerifying
		}
	case StatePartiallyVerified, StateUnverified, StateBlocked:
		allowed = to == StateRunning || to == StateVerifying || to == StateFailed || to == StateCancelled
	}

	if !allowed {
		return fmt.Errorf("illegal transition %s -> %s", from, to)
	}
	return nil
}

func TransitionState(current *TaskState, to TaskState, allRequiredVerified bool) (TaskState, error) {
	if err := CanTransition(*current, to, allRequiredVerified); err != nil {
		return *current, err
	}
	prev := *current
	*current = to
	return prev, nil
}
