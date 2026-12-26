import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const action = parse(
	readFileSync(".github/actions/pull-test-image/action.yml", "utf8"),
).runs.steps[0].run;

// Execute the composite step, including its EXIT trap. No privileged
// commands or Docker requests leave Bash.
const runner = `
phase=install
restarts=0
sudo() {
  case "$1" in
    test) [ "$HAS_FILE" = yes ] && [ "$2" != -L ] ;;
    cat) echo '{}' ;;
    cp)
      if [ "$4" = /etc/docker/daemon.json ]; then
        echo saved
      elif [ "$4" = "$original_config" ] && [ "$5" = /etc/docker/daemon.json ]; then
        echo restored
        phase=restore
      else
        exit 97
      fi
      ;;
    install) return 0 ;;
    rm)
      if [ "$4" = /etc/docker/daemon.json ]; then
        echo removed
        phase=restore
      fi
      ;;
    systemctl)
      case "$2 $3" in
        "restart docker.service")
          restarts=$((restarts + 1))
          echo "restart $phase"
          [ "$phase" != "$FAIL_PHASE" ] || [ "$restarts" = "$RECOVER_AT" ]
          ;;
        "show docker.service") echo "$RESULT"; [ "$FAULT" != show ] ;;
        "reset-failed docker.service") echo "reset $phase"; [ "$FAULT" != reset ] ;;
        *) exit 98 ;;
      esac ;;
    *) exit 99 ;;
  esac
}
docker() { echo "docker $1 $phase"; }
node() { echo "test-image"; }
jq() { cat; }
`;

it.each([
	["install", "start-limit-hit", 2, 0, "no", "none"],
	["install", "start-limit-hit", 3, 1, "yes", "none"],
	["restore", "start-limit-hit", 3, 0, "yes", "none"],
	["restore", "exit-code", 3, 1, "no", "none"],
	["restore", "start-limit-hit", 4, 1, "yes", "none"],
	["restore", "start-limit-hit", 3, 1, "no", "show"],
	["restore", "start-limit-hit", 3, 1, "yes", "reset"],
] as const)(
	"Docker %s reports %s, healthy on start %i, exit %i, daemon file %s, fault %s",
	(phase, result, recover, expected, hasFile, fault) => {
		const temp = mkdtempSync(join(tmpdir(), "pull-test-image-"));
		try {
			const run = spawnSync("bash", ["-c", runner + action], {
				encoding: "utf8",
				timeout: 5000,
				env: {
					NODE_ENV: "test",
					PATH: "/usr/bin:/bin",
					RUNNER_TEMP: temp,
					FAIL_PHASE: phase,
					RESULT: result,
					RECOVER_AT: String(recover),
					HAS_FILE: hasFile,
					FAULT: fault,
				},
			});
			expect(run.status, run.stderr + run.stdout).toBe(expected);
			expect(run.stdout.match(/^reset .+$/gm) ?? []).toEqual(
				result === "start-limit-hit" && fault !== "show"
					? [`reset ${phase}`]
					: [],
			);
			expect(run.stdout.match(/^(saved|restored|removed)$/gm)).toEqual(
				hasFile === "yes" ? ["saved", "restored"] : ["removed"],
			);
			if (phase === "install" && expected === 1)
				expect(run.stdout).not.toContain("docker pull");
			else expect(run.stdout).toContain("docker pull install");
			expect(run.stdout).toContain("restart restore");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	},
);
