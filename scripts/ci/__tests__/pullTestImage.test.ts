import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const action = parse(
	readFileSync(".github/actions/pull-test-image/action.yml", "utf8"),
).runs.steps[0].run;

// Execute the composite step, including its EXIT trap. Model a clean runner
// with no daemon file. No privileged commands or Docker requests leave Bash.
const runner = `
phase=install
restarts=0
sudo() {
  case "$1" in
    test) return 1 ;;
    install) return 0 ;;
    rm) phase=restore; return 0 ;;
    systemctl)
      case "$2 $3" in
        "restart docker.service")
          restarts=$((restarts + 1))
          echo "restart $phase"
          [ "$phase" != "$FAIL_PHASE" ] || [ "$restarts" = "$RECOVER_AT" ]
          ;;
        "show docker.service") echo "$RESULT" ;;
        "reset-failed docker.service") echo "reset $phase" ;;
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
	["install", "start-limit-hit", 2, 0],
	["restore", "start-limit-hit", 3, 0],
	["restore", "exit-code", 3, 1],
	["restore", "start-limit-hit", 4, 1],
] as const)(
	"Docker %s reports %s, healthy on start %i",
	(phase, result, recover, expected) => {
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
				},
			});
			expect(run.status, run.stderr + run.stdout).toBe(expected);
			expect(run.stdout.match(/^reset .+$/gm) ?? []).toEqual(
				result === "start-limit-hit" ? [`reset ${phase}`] : [],
			);
			expect(run.stdout).toContain("docker pull install");
			expect(run.stdout).toContain("restart restore");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	},
);
