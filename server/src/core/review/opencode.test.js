/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

import { jest } from "@jest/globals"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { readFileSync } from "node:fs"
import * as opencode from "./opencode.js"
import { KEEP_LINE_HEAD_CHARS, REVIEWER_DIRECTIVE } from "./gemini.js"
import { createOutputSchema } from "./schema.js"

const {
    OPENCODE_AGENT,
    OPENCODE_EFFORTS,
    buildOpencodeArgs,
    opencodeEffortsOf,
    keepOpencodeLine,
    opencodeEnv,
    parseOpencodeOutput,
} = opencode

const schema = createOutputSchema(
    readFileSync(new URL("./codex-output.schema.json", import.meta.url))
)
const validator = schema.validator()
const runAndParse = (args) => opencode.runAndParse({ schema, ...args })

const baseConfig = (over = {}) => ({
    reviewer: {
        provider: "opencode",
        opencode: {
            binary: "opencode",
            model: "opencode/gemini-4-neon",
            effort: "high",
            timeoutSeconds: 30,
            extraArgs: [],
            ...over,
        },
    },
    limits: { codexTimeoutSeconds: 60, maxCodexOutputBytes: 65536 },
})

const fakeSpawn = (behavior) =>
    jest.fn(() => {
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = jest.fn()
        process.nextTick(() => behavior(child))
        return child
    })

// Event lines as `opencode run --format json` (v2.4.4) prints them.
const event = (type, part = {}, extra = {}) =>
    JSON.stringify({ type, timestamp: 1, sessionID: "ses_1", part, ...extra })
const text = (t) => event("text", { type: "text", text: t })
const stream = (...lines) => lines.join("\n") + "\n"
const CLEAN = JSON.stringify({ status: "GOOD_TO_GO", findings: [] })
const FINDING = {
    file: "a.js",
    line: 3,
    severity: "major",
    category: "bug",
    message: "off by one",
}

describe("opencode efforts", () => {
    test("neon offers xhigh, high and medium; muse ember offers high", () => {
        expect(OPENCODE_EFFORTS["opencode/gemini-4-neon"]).toEqual([
            "xhigh",
            "high",
            "medium",
        ])
        expect(opencodeEffortsOf("opencode/muse-ember-1.0")).toEqual(["high"])
        expect(opencodeEffortsOf("constructor")).toBeNull()
        expect(opencodeEffortsOf("google/gemini-4-neon")).toBeNull()
    })
})

describe("buildOpencodeArgs", () => {
    test("runs standalone as the read-only agent with model#effort", () => {
        expect(buildOpencodeArgs({ config: baseConfig() })).toEqual([
            "run",
            "--standalone",
            "--archived",
            "--agent",
            OPENCODE_AGENT,
            "--format",
            "json",
            "-m",
            "opencode/gemini-4-neon#high",
            REVIEWER_DIRECTIVE,
        ])
    })

    test("null effort runs the model's default; extraArgs precede the message", () => {
        const args = buildOpencodeArgs({
            config: baseConfig({
                model: "opencode/muse-ember-1.0",
                effort: null,
                extraArgs: ["--thinking"],
            }),
        })
        expect(args.slice(-4)).toEqual([
            "-m",
            "opencode/muse-ember-1.0",
            "--thinking",
            REVIEWER_DIRECTIVE,
        ])
    })

    test("defaults apply without a config block", () => {
        const args = buildOpencodeArgs({ config: {} })
        expect(args).toContain("opencode/gemini-4-neon")
    })
})

describe("opencodeEnv", () => {
    test("defines the read-only agent and shuts out the reviewed repo's config", () => {
        const env = opencodeEnv({ PATH: "/bin", HOME: "/h" })
        expect(env.PATH).toBe("/bin")
        expect(env.REVIEW_ORCH_SKIP).toBe("1")
        expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1")
        expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1")
        const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
        expect(cfg.snapshot).toBe(false)
        const agent = cfg.agent[OPENCODE_AGENT]
        expect(agent.mode).toBe("primary")
        // Allowlist: the wildcard deny first, then only the read tools.
        expect(Object.entries(agent.permission)).toEqual([
            ["*", "deny"],
            ["read", "allow"],
            ["grep", "allow"],
            ["glob", "allow"],
        ])
    })
})

describe("parseOpencodeOutput", () => {
    test("empty stdout", () => {
        expect(parseOpencodeOutput("", validator).error.code).toBe(
            "EMPTY_OUTPUT"
        )
    })

    test("no JSON event lines", () => {
        expect(parseOpencodeOutput("hello\nworld", validator).error.code).toBe(
            "INVALID_JSON"
        )
    })

    test("an error event fails the run with its message", () => {
        const out = parseOpencodeOutput(
            stream(
                event("step_start"),
                event("error", undefined, {
                    error: { type: "unknown", message: "API key expired" },
                })
            ),
            validator
        )
        expect(out.error).toEqual({
            code: "OPENCODE_ERROR",
            message: "API key expired",
        })
    })

    test("an error event without a message names its type", () => {
        const out = parseOpencodeOutput(
            stream(event("error", undefined, { error: { type: "auth" } })),
            validator
        )
        expect(out.error.message).toBe("opencode returned auth")
        const bare = parseOpencodeOutput(
            stream(event("error", undefined, {})),
            validator
        )
        expect(bare.error.message).toBe("opencode returned an unknown error")
    })

    test("a run without a text reply", () => {
        const out = parseOpencodeOutput(
            stream(event("step_start"), event("step_finish")),
            validator
        )
        expect(out.error.code).toBe("EMPTY_RESULT")
    })

    test("the last text part is the reply; earlier ones and other lines are ignored", () => {
        const out = parseOpencodeOutput(
            stream(
                "not an event",
                text("Let me read the files first."),
                event("tool_use", { tool: "read" }),
                text(JSON.stringify({ status: "ISSUES", findings: [FINDING] }))
            ),
            validator
        )
        expect(out.ok).toBe(true)
        expect(out.salvaged).toBe(false)
        expect(out.value.status).toBe("ISSUES")
        expect(out.value.findings[0]).toMatchObject(FINDING)
    })

    test("a fenced reply is unwrapped without salvage", () => {
        const out = parseOpencodeOutput(
            stream(text("```json\n" + CLEAN + "\n```")),
            validator
        )
        expect(out).toMatchObject({ ok: true, salvaged: false })
    })

    test("prose around the JSON is salvaged", () => {
        const out = parseOpencodeOutput(
            stream(text(`Here is my review: ${CLEAN} Thanks.`)),
            validator
        )
        expect(out).toMatchObject({ ok: true, salvaged: true })
    })

    test("a reply with no JSON object", () => {
        const out = parseOpencodeOutput(stream(text("All good!")), validator)
        expect(out.error.code).toBe("INVALID_JSON")
        const broken = parseOpencodeOutput(stream(text("{ nope")), validator)
        expect(broken.error.code).toBe("INVALID_JSON")
    })

    test("statuses and categories are coerced before validation", () => {
        const out = parseOpencodeOutput(
            stream(
                text(
                    JSON.stringify({
                        status: "GOOD_TO_GO_WITH_NOTES",
                        findings: [{ ...FINDING, category: "correctness" }],
                    })
                )
            ),
            validator
        )
        expect(out.ok).toBe(true)
        expect(out.value.status).toBe("ISSUES")
        expect(out.value.findings[0].category).toBe("other")
    })

    test("a schema-invalid reply", () => {
        const out = parseOpencodeOutput(
            stream(text(JSON.stringify({ status: "MAYBE", findings: [] }))),
            validator
        )
        expect(out.error.code).toBe("SCHEMA_INVALID")
        expect(out.error.details).toBeTruthy()
    })
})

describe("runAndParse", () => {
    test("spawns opencode in the repo with the prompt on stdin", async () => {
        let stdin = ""
        const spawn = fakeSpawn((child) => {
            child.stdin.on("data", (d) => (stdin += d))
            child.stdout.end(stream(text(CLEAN)))
            child.emit("close", 0, null)
        })
        const r = await runAndParse({
            repoRoot: "/repo",
            prompt: "PROMPT",
            config: baseConfig({ binary: "/bin/opencode" }),
            spawn,
        })
        expect(r.status).toBe("GOOD_TO_GO")
        expect(r.salvaged).toBe(false)
        const [binary, args, opts] = spawn.mock.calls[0]
        expect(binary).toBe("/bin/opencode")
        expect(args[0]).toBe("run")
        expect(opts.cwd).toBe("/repo")
        expect(opts.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1")
        expect(stdin).toBe("PROMPT")
        expect(r.raw.argv[0]).toBe("/bin/opencode")
    })

    test("a timeout escalates with the configured seconds", async () => {
        jest.useFakeTimers()
        try {
            const spawn = fakeSpawn((child) => {
                child.kill.mockImplementation(() =>
                    process.nextTick(() => child.emit("close", null, "SIGTERM"))
                )
            })
            const p = runAndParse({
                repoRoot: "/repo",
                prompt: "x",
                config: baseConfig({ timeoutSeconds: 5 }),
                spawn,
            })
            await jest.advanceTimersByTimeAsync(5000)
            const r = await p
            expect(r.status).toBe("ESCALATE")
            expect(r.reason).toBe("opencode timed out after 5s")
        } finally {
            jest.useRealTimers()
        }
    })

    test("runaway stdout escalates", async () => {
        const config = baseConfig()
        config.limits.maxCodexOutputBytes = 4096
        const spawn = fakeSpawn((child) => {
            child.kill.mockImplementation(() =>
                process.nextTick(() => child.emit("close", null, "SIGTERM"))
            )
            child.stdout.write("x".repeat(5000))
        })
        const r = await runAndParse({
            repoRoot: "/repo",
            prompt: "x",
            config,
            spawn,
        })
        expect(r.status).toBe("ESCALATE")
        expect(r.reason).toMatch(/exceeded 4096 bytes/)
    })

    test("a failed parse with a non-zero exit names the exit code", async () => {
        const spawn = fakeSpawn((child) => {
            child.stdout.end(
                stream(
                    event("error", undefined, {
                        error: { message: "API key expired" },
                    })
                )
            )
            child.emit("close", 1, null)
        })
        const r = await runAndParse({
            repoRoot: "/repo",
            prompt: "x",
            config: baseConfig(),
            spawn,
            validator,
        })
        expect(r.status).toBe("ESCALATE")
        expect(r.reason).toBe("opencode exited with code 1")
        expect(r.schemaError.message).toBe("API key expired")
    })

    test("a signal is named in the exit reason", async () => {
        const spawn = fakeSpawn((child) => {
            child.stdout.end("")
            child.emit("close", 1, "SIGKILL")
        })
        const r = await runAndParse({
            repoRoot: "/repo",
            prompt: "x",
            config: baseConfig(),
            spawn,
        })
        expect(r.reason).toBe("opencode exited with code 1 (signal SIGKILL)")
    })

    test("a failed parse with exit 0 names the parse error", async () => {
        const spawn = fakeSpawn((child) => {
            child.stdout.end(stream(text("no json here")))
            child.emit("close", 0, null)
        })
        const r = await runAndParse({
            repoRoot: "/repo",
            prompt: "x",
            config: baseConfig(),
            spawn,
        })
        expect(r.status).toBe("ESCALATE")
        expect(r.reason).toMatch(/^opencode output INVALID_JSON: /)
    })
})

describe("stdout filtering", () => {
    // A tool event carrying a whole file, as a read prints it.
    const toolEvent = (bytes) =>
        event("tool_use", {
            tool: "read",
            state: { status: "completed", output: "y".repeat(bytes) },
        })
    const run = (writes, cap = 4096) => {
        const config = baseConfig()
        config.limits.maxCodexOutputBytes = cap
        const spawn = fakeSpawn((child) => {
            child.kill.mockImplementation(() =>
                process.nextTick(() => child.emit("close", null, "SIGTERM"))
            )
            for (const w of writes) child.stdout.write(w)
            child.stdout.end()
            child.stdout.on("end", () => child.emit("close", 0, null))
        })
        return runAndParse({ repoRoot: "/r", prompt: "x", config, spawn })
    }

    test("keepOpencodeLine drops tool and step events only", () => {
        expect(keepOpencodeLine(event("tool_use"))).toBe(false)
        expect(keepOpencodeLine(` ${event("step_start")}`)).toBe(false)
        expect(keepOpencodeLine(event("step_finish"))).toBe(false)
        expect(keepOpencodeLine(text("hi"))).toBe(true)
        expect(keepOpencodeLine(event("error"))).toBe(true)
        expect(keepOpencodeLine("not json")).toBe(true)
    })

    test("tool events past the cap don't stop a healthy run", async () => {
        const r = await run([
            stream(event("step_start"), toolEvent(3000), event("step_finish")),
            stream(toolEvent(3000), text(CLEAN)),
        ])
        expect(r.status).toBe("GOOD_TO_GO")
        expect(r.raw.oversize).toBe(false)
        expect(r.raw.rawStdout).toBe(stream(text(CLEAN)))
    })

    test("a huge tool line split across chunks is dropped without buffering", async () => {
        const line = toolEvent(20000) + "\n"
        const cut = [10, KEEP_LINE_HEAD_CHARS + 5, 9000]
        const r = await run([
            line.slice(0, cut[0]),
            line.slice(cut[0], cut[1]),
            line.slice(cut[1], cut[2]),
            line.slice(cut[2]) + text(CLEAN),
        ])
        expect(r.status).toBe("GOOD_TO_GO")
        expect(r.raw.rawStdout).toBe(text(CLEAN))
    })

    test("a long kept line streams through, and so does its last unterminated piece", async () => {
        const reply = JSON.stringify({
            status: "ISSUES",
            findings: [{ ...FINDING, message: "z".repeat(600) }],
        })
        const line = text(reply)
        const r = await run([line.slice(0, 300), line.slice(300)])
        expect(r.status).toBe("ISSUES")
        expect(r.raw.rawStdout).toBe(line)
    })

    test("a short final line without a newline is judged at the end", async () => {
        const r = await run([stream(event("step_start")), text(CLEAN)])
        expect(r.status).toBe("GOOD_TO_GO")
        const dropped = await run([stream(text(CLEAN)), event("step_finish")])
        expect(dropped.raw.rawStdout).toBe(stream(text(CLEAN)))
    })

    test("a multibyte character split across chunks survives", async () => {
        const reply = JSON.stringify({
            status: "ISSUES",
            findings: [{ ...FINDING, message: "naïve ≠ ok" }],
        })
        const bytes = Buffer.from(stream(text(reply)))
        const at = bytes.indexOf(Buffer.from("≠")) + 1
        const r = await run([bytes.subarray(0, at), bytes.subarray(at)])
        expect(r.findings[0].message).toBe("naïve ≠ ok")
    })

    test("kept output past the cap still kills a runaway reply", async () => {
        const r = await run([text("w".repeat(5000))])
        expect(r.status).toBe("ESCALATE")
        expect(r.raw.oversize).toBe(true)
    })
})
