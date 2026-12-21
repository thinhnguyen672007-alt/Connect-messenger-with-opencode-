"""LangGraph orchestrator: Phase 6 (Messenger Send API) for Messenger -> OpenCode.

Runs ON Thinh's Fedora machine, inside the repo. Dispatches coding steps to
OpenCode (opencode/big-pickle), verifies after each step (test/build), and
routes failures back to OpenCode with the error output. Stops on unrecoverable
failure. State is checkpointed to .phase6-graph-state.json so a rerun resumes.
"""
import json
import os
import subprocess
import sys
import time
from typing import TypedDict

from langgraph.graph import StateGraph, START, END

REPO = os.path.expanduser("~/Documents/Messenger to Opencode")
STATE_FILE = os.path.join(REPO, ".phase6-graph-state.json")
LOG_FILE = os.path.join(REPO, ".phase6-graph.log")
PLAN = ".plan-phase6.md"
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
        "id": "task1-store",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 1 (store outbox listing and send-state transitions), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "run", "build"],
        "commits": 1,
    },
    {
        "id": "task2-store-tests",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 2 (store tests for outbox transitions), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/store.test.ts"],
        "commits": 1,
    },
    {
        "id": "task3-client",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 3 (create src/messenger.ts: splitMessageText + MessengerClient with error classification), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "run", "build"],
        "commits": 1,
    },
    {
        "id": "task4-client-tests",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 4 (create src/messenger.test.ts against a scripted fake Graph), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/messenger.test.ts"],
        "commits": 1,
    },
    {
        "id": "task5-sender",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 5 (create src/sender.ts: OutboxSender with breaker, throttle, expiry and credential guard), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "run", "build"],
        "commits": 1,
    },
    {
        "id": "task6-sender-tests",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 6 (create src/sender.test.ts), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/sender.test.ts"],
        "commits": 1,
    },
    {
        "id": "task7-wire",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 7 (wire the sender into src/server.ts; run npm test and the replay/queue/restart/opencode checkpoints unmodified before committing), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "test"],
        "commits": 1,
    },
    {
        "id": "task8-testcmd",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 8 (wire npm test to the messenger and sender suites), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "test"],
        "commits": 1,
    },
    {
        "id": "task9-checkpoint",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 9 (create scripts/fake-graph.ts and scripts/send-check.ts; run send-check twice plus replay-check, queue-check, restart-check, opencode-check once each, all passing, before committing), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "scripts/send-check.ts"],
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
