"""LangGraph orchestrator: Phase 3 (queue + worker) for Messenger -> OpenCode.

Runs ON Thinh's Fedora machine, inside the repo. Dispatches coding steps to
OpenCode (opencode/big-pickle), verifies after each step (test/build), and
routes failures back to OpenCode with the error output. Stops on unrecoverable
failure. State is checkpointed to .phase3-graph-state.json so a rerun resumes.
"""
import json
import os
import subprocess
import sys
import time
from typing import TypedDict

from langgraph.graph import StateGraph, START, END

REPO = os.path.expanduser("~/Documents/Messenger to Opencode")
STATE_FILE = os.path.join(REPO, ".phase3-graph-state.json")
LOG_FILE = os.path.join(REPO, ".phase3-graph.log")
PLAN = ".plan-phase3.md"
OPENCODE = os.path.expanduser("~/.opencode/bin/opencode")
STEP_TIMEOUT = 1500  # seconds per opencode step


def log(msg: str) -> None:
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with open(LOG_FILE, "a") as f:
        f.write(line + "\n")


def run(cmd: list[str], timeout: int = 300) -> tuple[int, str]:
    p = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, timeout=timeout)
    return p.returncode, (p.stdout + p.stderr)


def opencode(prompt: str) -> tuple[int, str]:
    return run([OPENCODE, "run", "--model", "opencode/big-pickle", prompt],
               timeout=STEP_TIMEOUT)


STEPS = [
    {
        "id": "task1-queue",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 1 (the queue: "
            "src/queue.ts + src/queue.test.ts), exactly as specified, with the "
            "two exact commit messages given there, in order. Run "
            "npx tsx src/queue.test.ts and make sure it passes before "
            "committing the test. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/queue.test.ts"],
        "commits": 2,
    },
    {
        "id": "task2-worker",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 2 (the worker "
            "stub: src/worker.ts + src/worker.test.ts), exactly as specified, "
            "with the two exact commit messages given there, in order. Run "
            "npx tsx src/worker.test.ts and make sure it passes before "
            "committing the test. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/worker.test.ts"],
        "commits": 2,
    },
    {
        "id": "task3-server",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 3 (wire the "
            "server: modify src/server.ts only), exactly as specified, with "
            "the exact commit message given there. Run npm run build and make "
            "sure it passes before committing. No explanatory comments beyond "
            "what is strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "run", "build"],
        "commits": 1,
    },
    {
        "id": "task4-testcmd",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 4 (wire npm "
            "test in package.json to also run the queue and worker suites), "
            "exactly as specified, with the exact commit message given there. "
            "Run npm test and make sure ALL suites pass before committing. "
            "Do not touch any other task."
        ),
        "verify": ["npm", "test"],
        "commits": 1,
    },
    {
        "id": "task5-replay",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 5 (update "
            "scripts/replay-check.ts for async worker processing), exactly as "
            "specified, with the exact commit message given there. Run "
            "npx tsx scripts/replay-check.ts THREE times back-to-back and "
            "make sure it passes all three before committing. Do not touch "
            "any other task."
        ),
        "verify": ["npx", "tsx", "scripts/replay-check.ts"],
        "commits": 1,
    },
    {
        "id": "task6-queuecheck",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 6 (create "
            "scripts/queue-check.ts: slow worker, fast webhook checkpoint), "
            "exactly as specified, with the exact commit message given there. "
            "Run npx tsx scripts/queue-check.ts twice back-to-back and make "
            "sure it passes both times before committing. Do not touch any "
            "other task."
        ),
        "verify": ["npx", "tsx", "scripts/queue-check.ts"],
        "commits": 1,
    },
]


class GraphState(TypedDict):
    step_index: int
    done: list[str]
    failed: str


def load_state() -> GraphState:
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE) as f:
            return json.load(f)
    return {"step_index": 0, "done": [], "failed": ""}


def save_state(s: GraphState) -> None:
    with open(STATE_FILE, "w") as f:
        json.dump(s, f)


def head_count() -> int:
    code, out = run(["git", "rev-list", "--count", "HEAD"])
    return int(out.strip()) if code == 0 else -1


def do_step(state: GraphState) -> GraphState:
    idx = state["step_index"]
    if idx >= len(STEPS):
        return state
    step = STEPS[idx]
    if step["id"] in state["done"]:
        state["step_index"] = idx + 1
        return state
    log(f"STEP {step['id']}: dispatching to OpenCode")
    before = head_count()
    code, out = opencode(step["prompt"])
    if code != 0:
        log(f"STEP {step['id']}: opencode exited {code}: {out[-800:]}")
    vcode, vout = run(step["verify"], timeout=600)
    if vcode != 0:
        log(f"STEP {step['id']}: verify FAILED, sending error back to OpenCode")
        fix_prompt = (
            f"Read {PLAN}. The step '{step['id']}' was implemented but its "
            f"verification command ({' '.join(step['verify'])}) fails with:\n"
            f"{vout[-3000:]}\nFix the implementation so the verification "
            "passes, then commit the fix with a message starting with "
            f"'fix: '. Keep changes minimal and within this step's scope."
        )
        opencode(fix_prompt)
        vcode, vout = run(step["verify"], timeout=600)
        if vcode != 0:
            state["failed"] = step["id"]
            save_state(state)
            log(f"STEP {step['id']}: STILL FAILING after fix attempt: {vout[-800:]}")
            return state
    after = head_count()
    made = after - before if before >= 0 and after >= 0 else -1
    log(f"STEP {step['id']}: verify OK, commits made this step: {made} "
        f"(expected ~{step['commits']})")
    state["done"].append(step["id"])
    state["step_index"] = idx + 1
    save_state(state)
    return state


def route(state: GraphState) -> str:
    if state.get("failed"):
        return END
    if state["step_index"] >= len(STEPS):
        return END
    return "step"


def main() -> int:
    os.chdir(REPO)
    state = load_state()
    log(f"graph start: state={state}")
    g = StateGraph(GraphState)
    g.add_node("step", do_step)
    g.add_edge(START, "step")
    g.add_conditional_edges("step", route, {"step": "step", END: END})
    app = g.compile()
    final = app.invoke(state, {"recursion_limit": 50})
    if final.get("failed"):
        log(f"GRAPH FAILED at step {final['failed']}")
        return 1
    log(f"GRAPH DONE: {final['done']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
