package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/nakata-app/nakata-execution-guard/internal/guard"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "serve":
		srv := guard.NewRPCServer()
		if err := srv.Serve(os.Stdin, os.Stdout); err != nil {
			fmt.Fprintf(os.Stderr, `{"ok":false,"error":%q}`+"\n", err.Error())
			os.Exit(1)
		}
	case "verify-audit":
		fs := flag.NewFlagSet("verify-audit", flag.ExitOnError)
		guardDir := fs.String("guard-dir", "", "guard state directory")
		_ = fs.Parse(os.Args[2:])
		eng, err := guard.LoadGuardEngine(*guardDir)
		if err != nil {
			fmt.Fprintf(os.Stderr, `{"valid":false,"error":%q}`+"\n", err.Error())
			os.Exit(5)
		}
		n, err := eng.Audit().VerifyChain()
		if err != nil {
			out, _ := json.Marshal(map[string]any{"valid": false, "error": err.Error()})
			fmt.Println(string(out))
			os.Exit(5)
		}
		out, _ := json.Marshal(map[string]any{"valid": true, "entries": n})
		fmt.Println(string(out))
	case "sanitize-output":
		raw, err := io.ReadAll(os.Stdin)
		if err != nil {
			os.Exit(1)
		}
		fmt.Print(guard.SanitizeModelOutput(string(raw)))
	case "platform":
		out, _ := json.MarshalIndent(guard.EvaluatePlatformIsolation(), "", "  ")
		fmt.Println(string(out))
	case "version":
		fmt.Println(`{"name":"nakata-execution-guard","runtime":"go","protocol":"jsonrpc-2.0"}`)
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "Usage: nakata-execution-guard <serve|verify-audit|sanitize-output|platform|version>")
}
