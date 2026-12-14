package guard

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"sync"
)

// JSON-RPC 2.0 protocol server operating over long-lived stdin/stdout NDJSON streams.

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type RPCServer struct {
	mu      sync.Mutex
	engines map[string]*GuardEngine
}

func NewRPCServer() *RPCServer {
	return &RPCServer{engines: make(map[string]*GuardEngine)}
}

func (s *RPCServer) getOrLoad(guardDir string) (*GuardEngine, error) {
	s.mu.Lock()
	if eng, ok := s.engines[guardDir]; ok {
		s.mu.Unlock()
		return eng, nil
	}
	s.mu.Unlock()

	eng, err := LoadGuardEngine(guardDir)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.engines[guardDir] = eng
	s.mu.Unlock()
	return eng, nil
}

func (s *RPCServer) Serve(r io.Reader, w io.Writer) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	enc := json.NewEncoder(w)

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal(line, &req); err != nil {
			_ = enc.Encode(rpcResponse{
				JSONRPC: "2.0",
				ID:      json.RawMessage("null"),
				Error:   &rpcError{Code: -32700, Message: "parse error: " + err.Error()},
			})
			continue
		}
		if req.JSONRPC != "2.0" {
			_ = enc.Encode(rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32600, Message: "invalid jsonrpc version"},
			})
			continue
		}

		res, rpcErr, shouldStop := s.dispatch(req.Method, req.Params)
		if len(req.ID) > 0 && string(req.ID) != "null" {
			resp := rpcResponse{JSONRPC: "2.0", ID: req.ID}
			if rpcErr != nil {
				resp.Error = rpcErr
			} else {
				resp.Result = res
			}
			if err := enc.Encode(resp); err != nil {
				return err
			}
		}
		if shouldStop {
			return nil
		}
	}
	return scanner.Err()
}

func (s *RPCServer) dispatch(method string, rawParams json.RawMessage) (any, *rpcError, bool) {
	switch method {
	case "guard/init":
		var p struct {
			WorkspaceRoot string          `json:"workspace_root"`
			GuardDir      string          `json:"guard_dir"`
			Goal          string          `json:"goal"`
			TaskID        string          `json:"task_id"`
			Policy        json.RawMessage `json:"policy"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		policy, err := ParsePolicyWithDefaults(p.Policy)
		if err != nil {
			return nil, &rpcError{Code: -32602, Message: "invalid policy: " + err.Error()}, false
		}
		eng, err := InitGuardEngine(p.WorkspaceRoot, p.GuardDir, p.Goal, policy, p.TaskID)
		if err != nil {
			return nil, &rpcError{Code: -32000, Message: err.Error()}, false
		}
		s.mu.Lock()
		s.engines[eng.guardDir] = eng
		s.mu.Unlock()
		return map[string]any{
			"ok":            true,
			"task_id":       eng.Task.TaskID,
			"guard_dir":     eng.guardDir,
			"state":         eng.Task.State,
			"snapshot_hash": eng.Task.CurrentSnapshotHash,
			"platform":      EvaluatePlatformIsolation(),
		}, nil, false

	case "guard/checkTool":
		var p struct {
			GuardDir string `json:"guard_dir"`
			ToolName string `json:"tool_name"`
			Input    any    `json:"input"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		allowed, reason := eng.CheckToolAllowed(p.ToolName, p.Input)
		return map[string]any{"allowed": allowed, "reason": reason}, nil, false

	case "guard/execTool":
		var p struct {
			GuardDir   string     `json:"guard_dir"`
			ToolCallID string     `json:"tool_call_id"`
			Program    string     `json:"program"`
			Args       []string   `json:"args"`
			ActionType ActionType `json:"action_type"`
			TimeoutMs  int64      `json:"timeout_ms"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		if p.ActionType == "" {
			p.ActionType = ActionCommandExec
		}
		if p.TimeoutMs <= 0 {
			p.TimeoutMs = 60000
		}
		ev, err := eng.ExecuteCommandThroughGateway(p.ToolCallID, p.Program, p.Args, p.ActionType, p.TimeoutMs)
		if err != nil {
			return nil, &rpcError{Code: -32002, Message: err.Error()}, false
		}
		return ev, nil, false

	case "guard/recordTool":
		var p struct {
			GuardDir  string             `json:"guard_dir"`
			Execution ToolExecutionInput `json:"execution"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		ev, err := eng.RecordToolExecution(p.Execution)
		if err != nil {
			return nil, &rpcError{Code: -32003, Message: err.Error()}, false
		}
		return ev, nil, false

	case "guard/rejectEvidenceClaim":
		var p struct {
			GuardDir string `json:"guard_dir"`
			Claim    any    `json:"claim"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		if err := eng.RejectUntrustedEvidenceClaim(p.Claim); err != nil {
			return nil, &rpcError{Code: -32004, Message: err.Error()}, false
		}
		return map[string]any{"rejected": true}, nil, false

	case "guard/verify":
		var p struct {
			GuardDir string             `json:"guard_dir"`
			Specs    []VerificationSpec `json:"specs"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		recs, err := eng.RunVerifications(p.Specs)
		if err != nil {
			return nil, &rpcError{Code: -32005, Message: err.Error()}, false
		}
		return recs, nil, false

	case "guard/complete":
		var p struct {
			GuardDir  string `json:"guard_dir"`
			ModelText string `json:"model_text"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		dec, err := eng.EvaluateCompletion(p.ModelText)
		if err != nil {
			return nil, &rpcError{Code: -32006, Message: err.Error()}, false
		}
		return dec, nil, false

	case "guard/status":
		var p struct {
			GuardDir string `json:"guard_dir"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		return eng.Snapshot(), nil, false

	case "guard/verifyAudit":
		var p struct {
			GuardDir string `json:"guard_dir"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		eng, err := s.getOrLoad(p.GuardDir)
		if err != nil {
			return nil, &rpcError{Code: -32001, Message: err.Error()}, false
		}
		count, err := eng.Audit().VerifyChain()
		if err != nil {
			return map[string]any{"valid": false, "error": err.Error()}, nil, false
		}
		return map[string]any{"valid": true, "entries": count}, nil, false

	case "guard/sanitizeOutput":
		var p struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}, false
		}
		return map[string]any{"sanitized": SanitizeModelOutput(p.Text)}, nil, false

	case "guard/platformInfo":
		return EvaluatePlatformIsolation(), nil, false

	case "guard/shutdown":
		return map[string]any{"ok": true}, nil, true

	default:
		return nil, &rpcError{Code: -32601, Message: fmt.Sprintf("method not found: %s", method)}, false
	}
}
