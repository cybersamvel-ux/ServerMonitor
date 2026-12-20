// Command smagent is the servermetric server agent. See PROTOCOL.md.
package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

var (
	version = "dev"
	commit  = "dev"
)

type okResponse struct {
	OK   bool `json:"ok"`
	Data any  `json:"data"`
}

type errResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
	Code  string `json:"code"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout))
}

// globalFlags handles options before the command:
//
//	--lang=en          language of messages (when the environment can't carry SMAGENT_LANG)
//	--args64 <base64>  the whole argument list as a base64 JSON array: no
//	                   shell quoting, so it's the same from sh, cmd.exe and PowerShell
func globalFlags(args []string) ([]string, error) {
	for len(args) > 0 {
		switch {
		case strings.HasPrefix(args[0], "--lang="):
			cliLang = parseLang(strings.TrimPrefix(args[0], "--lang="))
			args = args[1:]
		case args[0] == "--args64" && len(args) == 2:
			raw, err := base64.StdEncoding.DecodeString(args[1])
			var list []string
			if err == nil {
				err = json.Unmarshal(raw, &list)
			}
			if err != nil {
				return nil, badArgs("--args64: %v", err)
			}
			args = list
		default:
			return args, nil
		}
	}
	return args, nil
}

// run dispatches a command and prints exactly one JSON object. Never panics.
func run(args []string, out io.Writer) (code int) {
	defer func() {
		if r := recover(); r != nil {
			writeErr(out, failed(T("Внутренняя ошибка агента: %v", "Internal agent error: %v"), r))
			code = 1
		}
	}()
	args, err := globalFlags(args)
	if err != nil {
		writeErr(out, err)
		return 1
	}
	if len(args) == 1 && args[0] == "winservice" {
		if err := runWindowsService(); err != nil {
			writeErr(out, err)
			return 1
		}
		return 0
	}
	if len(args) == 1 && args[0] == "daemon" {
		// The daemon logs to stderr; stdout gets JSON only if it cannot start.
		if err := runDaemon(); err != nil {
			writeErr(out, err)
			return 1
		}
		return 0
	}
	data, err := dispatch(args)
	if err != nil {
		writeErr(out, err)
		return 1
	}
	if data == nil {
		data = empty{}
	}
	b, err := json.Marshal(okResponse{OK: true, Data: data})
	if err != nil {
		writeErr(out, failed(T("Не удалось сформировать JSON: %v", "Failed to build JSON: %v"), err))
		return 1
	}
	fmt.Fprintln(out, string(b))
	return 0
}

func writeErr(out io.Writer, err error) {
	var ae *agentError
	resp := errResponse{OK: false, Error: err.Error(), Code: codeFailed}
	if errors.As(err, &ae) {
		resp.Code = ae.Code
		resp.Error = ae.Msg
	}
	b, _ := json.Marshal(resp)
	fmt.Fprintln(out, string(b))
}

const usageCmds = "smagent <version|info|platform|update|autoupdate|metrics|docker|ports|firewall|swap|services|service|alerts|traffic|sites|logins|guard|push|daemon> ..."

// usageText: "Использование: <cmd>" / "Usage: <cmd>" in the CLI language.
func usageText(cmd string) string { return T("Использование: ", "Usage: ") + cmd }

func dispatch(args []string) (any, error) {
	if len(args) == 0 {
		return nil, badArgs("%s", usageText(usageCmds))
	}
	cmd, rest := args[0], args[1:]
	sub := ""
	if len(rest) > 0 {
		sub = rest[0]
	}
	noArgs := func(n int) error {
		if len(rest) > n {
			return badArgs(T("Лишние аргументы: %s", "Unexpected arguments: %s"), strings.Join(rest[n:], " "))
		}
		return nil
	}
	switch cmd {
	case "version", "--version":
		return map[string]string{"version": version, "commit": commit}, nil
	case "info":
		if err := noArgs(0); err != nil {
			return nil, err
		}
		return cmdInfo()
	case "metrics":
		if err := noArgs(0); err != nil {
			return nil, err
		}
		return cmdMetrics()
	case "docker":
		switch sub {
		case "ps":
			if err := noArgs(1); err != nil {
				return nil, err
			}
			return cmdDockerPs()
		case "action":
			return cmdDockerAction(rest[1:])
		case "logs":
			return cmdDockerLogs(rest[1:])
		case "run":
			return cmdDockerRun(rest[1:])
		case "recreate":
			return cmdDockerRecreate(rest[1:])
		}
		return nil, badArgs("%s", usageText("smagent docker <ps|action|logs|run|recreate> ..."))
	case "ports":
		if err := noArgs(0); err != nil {
			return nil, err
		}
		return cmdPorts()
	case "firewall":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent firewall <status|allow|deny|delete|enable|disable> ..."))
		}
		return cmdFirewall(sub, rest[1:])
	case "swap":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent swap <status|create|remove|swappiness> ..."))
		}
		return cmdSwap(sub, rest[1:])
	case "services":
		if err := noArgs(0); err != nil {
			return nil, err
		}
		return cmdServices()
	case "service":
		if sub == "action" {
			return cmdServiceAction(rest[1:])
		}
		return nil, badArgs("%s", usageText("smagent service action <start|stop|restart> <name>"))
	case "traffic":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent traffic <status|set|reset> ..."))
		}
		return cmdTraffic(sub, rest[1:])
	case "alerts":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent alerts <get|set|defaults|events|check> ..."))
		}
		return cmdAlerts(sub, rest[1:])
	case "guard":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent guard <status|on|off|accept|act> ..."))
		}
		return cmdGuard(sub, rest[1:])
	case "logins":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent logins <status|forget|mine>"))
		}
		return cmdLogins(sub, rest[1:])
	case "disk":
		return cmdDisk(sub)
	case "history":
		return cmdHistory(rest)
	case "backups":
		return cmdBackups(sub)
	case "secupdates":
		return cmdSecUpdates(sub)
	case "sites":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent sites <list|set|check> ..."))
		}
		return cmdSites(sub, rest[1:])
	case "push":
		if sub == "" {
			return nil, badArgs("%s", usageText("smagent push <add|remove|mute|quiet|repeat|digest|lang|phone|channel|status|test> ..."))
		}
		return cmdPush(sub, rest[1:])
	case "update":
		return cmdUpdate(sub, rest[min(1, len(rest)):])
	case "autoupdate":
		return cmdAutoUpdate(sub)
	case "platform":
		return detectPlatform(), nil
	case "daemon":
		return nil, badArgs("%s", T("Команда daemon не принимает аргументов", "The daemon command takes no arguments"))
	}
	return nil, badArgs(T("Неизвестная команда %q. %s", "Unknown command %q. %s"), cmd, usageText(usageCmds))
}
