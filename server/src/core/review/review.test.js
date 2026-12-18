/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

import { jest } from "@jest/globals"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
    handleReview,
    computeReviewConfigHash,
    createReviewHandler,
    computeExtrasHash,
    computeReviewKey,
    defaultInflight,
    reviewSessionFolders,
    snapshotInFlight,
    EXCLUSION_TTL_MS,
    activeExclusions,
    exclusionExpiresAt,
} from "./review.js"
import { recordLink } from "./linked.js"
import { ContextError } from "./context.js"
import { createOutputSchema } from "./schema.js"
import { createReviewRules, RulesError } from "./rules.js"
import { createStateStore } from "../../state.js"

const minimalConfig = () => ({
    port: 7777,
    bind: "127.0.0.1",
    authToken: "tok",
    allowedRoots: ["/repo"],
    codex: {
        binary: "codex",
        model: "gpt-5-codex",
        ignoreProjectRules: true,
        extraArgs: [],
    },
    limits: {
        maxCodexRounds: 3,
        maxBlocks: 2,
        idleResetMinutes: 10,
        codexTimeoutSeconds: 240,
        maxPayloadBytes: 262144,
        maxFileBytes: 65536,
        maxFiles: 40,
    },
    ignorePaths: [],
    blockingSeverities: ["blocker", "major"],
})

const happyContext = {
    repo: "repo",
    repoRoot: "/repo",
    branch: "main",
    key: "/repo|main",
}

// The cache keys a real review under `cfg` would have stored (no extras,
// no core versions, as these tests call handleReview without them).
const cacheKeysFor = (cfg, provider = null) => ({
    reviewConfigHash: computeReviewConfigHash(cfg, provider),
    reviewKey: computeReviewKey({
        config: cfg,
        provider: provider ?? cfg.reviewer?.provider ?? "codex",
    }),
})

// Helper for tests that seed lastBaseline. Every cache shortcut requires
// the review key to match, so a seed that wants to hit the unchanged
// branch carries the keys for the config it's testing under.
const seededBaseline = (progressHash, cfg = minimalConfig()) => ({
    headSha: "abc1234",
    progressHash,
    ...cacheKeysFor(cfg),
})

const makePayload = (overrides = {}) => ({
    headSha: "abc1234",
    files: {
        modified: [{ path: "a.js" }],
        untracked: [],
        deleted: [],
        renamed: [],
        priorFindingContext: [],
    },
    totalBytes: 100,
    truncated: false,
    promptText: "=== FILE: a.js (modified) ===\nbody",
    promptHash: "p-hash-1",
    progressHash: "g-hash-1",
    priorFindingPaths: [],
    blockHashes: ["block-a.js"],
    contentHashes: ["content-a.js"],
    empty: false,
    nonBinaryFileCount: 1,
    ...overrides,
})

const makeStoreInMemory = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "review-store-"))
    const filePath = path.join(dir, "state.json")
    const store = createStateStore({ filePath, now: () => 0 })
    store.__dir = dir
    return store
}

const cleanupStore = (store) => {
    rmSync(store.__dir, { recursive: true, force: true })
}

const makeDeps = (over = {}) => ({
    // Like git outside a repo: the fast-path probes find no HEAD, so
    // tests that don't stub them take the slow path.
    git: async () => {
        throw new Error("fatal: not a git repository")
    },
    resolveContext: () => happyContext,
    buildPayload: () => makePayload(),
    runAndParse: async () => ({
        status: "GOOD_TO_GO",
        findings: [],
        raw: { durationMs: 12, exitCode: 0, timedOut: false },
    }),
    ...over,
})

describe("handleReview — request validation & error mapping", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("returns 400 when cwd missing", async () => {
        const r = await handleReview({
            body: {},
            config: minimalConfig(),
            store,
            deps: makeDeps(),
        })
        expect(r.httpStatus).toBe(400)
        expect(r.body.code).toBe("INVALID_REQUEST")
    })

    test("returns 400 with NOT_A_GIT_REPO context error", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                resolveContext: () => {
                    throw new ContextError(
                        "NOT_A_GIT_REPO",
                        "not a git repository"
                    )
                },
            }),
        })
        expect(r.httpStatus).toBe(400)
        expect(r.body.code).toBe("NOT_A_GIT_REPO")
    })

    test("returns 403 when cwd is outside allowedRoots", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                resolveContext: () => {
                    throw new ContextError("NOT_IN_ALLOWED_ROOT", "nope")
                },
            }),
        })
        expect(r.httpStatus).toBe(403)
    })

    test("escalates with EMPTY_PAYLOAD when no reviewable files", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        empty: true,
                        nonBinaryFileCount: 0,
                        promptText: "",
                    }),
            }),
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("EMPTY_PAYLOAD")
    })
})

describe("handleReview — happy paths", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("returns GOOD_TO_GO and resets counters", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps(),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(r.body.state.codexRounds).toBe(0)
        expect(r.body.state.blockCount).toBe(0)
    })

    test("passes ISSUES findings through and consumes blockCount on stop_hook", async () => {
        const findings = [
            {
                file: "a.js",
                line: 1,
                severity: "blocker",
                category: "bug",
                message: "boom",
            },
        ]
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings,
                    raw: { durationMs: 20, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.findings).toEqual(findings)
        expect(r.body.state.codexRounds).toBe(1)
        expect(r.body.state.blockCount).toBe(1)
    })

    test("ISSUES from a manual (non stop_hook) trigger does NOT consume blockCount", async () => {
        const findings = [
            {
                file: "a.js",
                line: 1,
                severity: "blocker",
                category: "bug",
                message: "boom",
            },
        ]
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings,
                    raw: { durationMs: 20, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.state.codexRounds).toBe(1)
        expect(r.body.state.blockCount).toBe(0)
    })
})

describe("handleReview — change detection", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const issueFindings = [
        {
            file: "a.js",
            line: 1,
            severity: "blocker",
            category: "bug",
            message: "x",
        },
    ]

    test("unchanged baseline + last status GOOD_TO_GO → NO_CHANGES", async () => {
        // Seed: a GOOD_TO_GO result already persisted.
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 0,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "GOOD_TO_GO",
        })
        const codexSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0, timedOut: false },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: codexSpy }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(codexSpy).not.toHaveBeenCalled()
    })

    test("unchanged baseline + last status ISSUES → NO_PROGRESS_WITH_OPEN_ISSUES (no codex call)", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: issueFindings,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
        })
        const codexSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: codexSpy }),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(r.body.findings).toEqual(issueFindings)
        // Phase 3 contract: priorFindings is the blocker subset, so
        // blockingFindings mirrors findings on NO_PROGRESS.
        expect(r.body.blockingFindings).toEqual(issueFindings)
        expect(codexSpy).not.toHaveBeenCalled()
        // blockCount consumed (stop_hook trigger).
        expect(r.body.state.blockCount).toBe(1)
        // codexRounds NOT consumed.
        expect(r.body.state.codexRounds).toBe(1)
    })

    test("NO_PROGRESS resanitizes cached priorFindings (drops unsafe paths)", async () => {
        // Simulate legacy/corrupt state that still has an unsafe path
        // from a pre-sanitization run.
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [
                {
                    file: "../../secret.txt",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "legacy unsafe",
                },
                {
                    file: "a.js",
                    line: 2,
                    severity: "blocker",
                    category: "bug",
                    message: "legit",
                },
            ],
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps(),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(r.body.findings).toEqual([
            expect.objectContaining({ file: "a.js" }),
        ])
        expect(r.body.blockingFindings).toEqual(r.body.findings)
    })

    test("NO_PROGRESS via mcp_tool does NOT increment blockCount", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: issueFindings,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps(),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(r.body.state.blockCount).toBe(0)
    })

    test("changed progressHash → codex IS called", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            lastBaseline: { progressHash: "OLD-HASH" },
            priorFindings: issueFindings,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
        })
        const codexSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0, timedOut: false },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: codexSpy }),
        })
        expect(codexSpy).toHaveBeenCalled()
        expect(r.body.status).toBe("GOOD_TO_GO")
    })
})

describe("handleReview — cap escalations", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("ESCALATE with MAX_BLOCKS once blockCount cap is hit (stop_hook only)", async () => {
        const cfg = minimalConfig()
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: cfg.limits.maxBlocks,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            // Realistic seed: a real ISSUES context has its findings.
            // An empty-priorFindings shape is the broken state that the
            // v0.1.31 recovery exemption is designed to escape from.
            priorFindings: [
                {
                    file: "a.js",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "boom",
                },
            ],
            lastBaseline: { progressHash: "g" },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            deps: makeDeps(),
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("MAX_BLOCKS")
    })

    test("ESCALATE with MAX_CODEX_ROUNDS when codexRounds cap is hit", async () => {
        const cfg = minimalConfig()
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: cfg.limits.maxCodexRounds,
            blockCount: 0,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            priorFindings: [],
            lastBaseline: { progressHash: "OLD" },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: cfg,
            store,
            deps: makeDeps({
                runAndParse: async () => {
                    throw new Error("codex should not have been spawned")
                },
            }),
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("MAX_CODEX_ROUNDS")
    })

    test("mcp_tool calls bypass the MAX_BLOCKS cap", async () => {
        const cfg = minimalConfig()
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 0,
            blockCount: cfg.limits.maxBlocks,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            priorFindings: [],
            lastBaseline: { progressHash: "OLD" },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: cfg,
            store,
            deps: makeDeps(),
        })
        // Codex ran (because progressHash differs from OLD), GOOD_TO_GO
        // reset the counters.
        expect(r.body.status).toBe("GOOD_TO_GO")
    })
})

describe("handleReview — codex errors", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("escalates with CODEX_ERROR when codex returns ESCALATE", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex output failed schema",
                    raw: { durationMs: 5, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.code).toBe("CODEX_ERROR")
        expect(r.body.reason).toMatch(/failed schema/)
        // Still counted as a codexRounds increment so a busted reviewer
        // can't burn unlimited rounds.
        expect(r.body.state.codexRounds).toBe(1)
    })

    test("returns 502 when runAndParse throws", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => {
                    throw new Error("codex spawn failed")
                },
            }),
        })
        expect(r.httpStatus).toBe(502)
        expect(r.body.reason).toMatch(/codex spawn failed/)
    })

    test("returns 500 when buildPayload throws", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => {
                    throw new Error("git blew up")
                },
            }),
        })
        expect(r.httpStatus).toBe(500)
    })

    const gitTimeout = () =>
        Object.assign(new Error("git diff timed out after 30000ms"), {
            code: "GIT_TIMEOUT",
        })

    test("a git timeout while resolving the context is a transient 503", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                resolveContext: async () => {
                    throw gitTimeout()
                },
            }),
        })
        expect(r.httpStatus).toBe(503)
        expect(r.body).toMatchObject({
            status: "ESCALATE",
            code: "GIT_TIMEOUT",
        })
    })

    test("a git timeout while building the payload is a transient 503 that changes no state", async () => {
        const r = await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: async () => {
                    throw gitTimeout()
                },
            }),
        })
        expect(r.httpStatus).toBe(503)
        expect(r.body.code).toBe("GIT_TIMEOUT")
        expect(r.body.reason).toMatch(/timed out/)
        const state = store.get(happyContext)
        expect(state.codexRounds).toBe(0)
        expect(state.lastBaseline ?? null).toBeNull()
    })

    test("the shell's git and spawn capabilities reach every git and reviewer call", async () => {
        const git = jest.fn()
        const spawn = jest.fn()
        const seen = {}
        await handleReview({
            body: { cwd: "/repo" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                git,
                spawn,
                resolveContext: async (args) => {
                    seen.context = args.git
                    return happyContext
                },
                buildPayload: async (args) => {
                    seen.payload = args.git
                    return makePayload()
                },
                runAndParse: async (args) => {
                    seen.spawn = args.spawn
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: { durationMs: 1, exitCode: 0, timedOut: false },
                    }
                },
            }),
        })
        expect(seen).toEqual({ context: git, payload: git, spawn })
    })
})

describe("handleReview — finding-path sanitization", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("drops findings with unsafe paths (../) and stores only safe in-payload ones", async () => {
        // Payload exposes "src/safe.js"; Codex returns a mix of unsafe
        // paths and one legitimate finding.
        const payload = makePayload({
            files: {
                modified: [{ path: "src/safe.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payload,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        {
                            file: "../../secret.txt",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "evil",
                        },
                        {
                            file: "src/safe.js",
                            line: 2,
                            severity: "blocker",
                            category: "bug",
                            message: "real issue",
                        },
                        {
                            file: "/etc/passwd",
                            line: 3,
                            severity: "major",
                            category: "security",
                            message: "absolute path",
                        },
                    ],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.findings).toEqual([
            expect.objectContaining({ file: "src/safe.js" }),
        ])
        expect(r.body.droppedFindings.length).toBe(2)
        const persisted = store.get(happyContext)
        expect(persisted.priorFindings).toEqual([
            expect.objectContaining({ file: "src/safe.js" }),
        ])
    })
})

describe("handleReview — unchanged ESCALATE short-circuit", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("unchanged baseline + last status ESCALATE returns cached CODEX_ERROR_CACHED without spawning codex", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            lastReviewedAt: 1,
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "codex output failed schema",
            priorFindings: [],
        })
        const codexSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: codexSpy }),
        })
        expect(codexSpy).not.toHaveBeenCalled()
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("CODEX_ERROR_CACHED")
        expect(r.body.reason).toMatch(/failed schema/)
        // codexRounds did NOT increment because codex didn't run.
        expect(r.body.state.codexRounds).toBe(1)
        // blockCount DID increment because this was a stop_hook.
        expect(r.body.state.blockCount).toBe(1)
    })

    test("unchanged ESCALATE via mcp_tool does not consume blockCount", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            lastReviewedAt: 1,
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "codex output failed schema",
            priorFindings: [],
        })
        const codexSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: codexSpy }),
        })
        expect(codexSpy).not.toHaveBeenCalled()
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.state.blockCount).toBe(0)
    })

    test("ESCALATE persists lastEscalateReason so the next call can surface it", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex output unparseable",
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        const persisted = store.get(happyContext)
        expect(persisted.lastResultStatus).toBe("ESCALATE")
        expect(persisted.lastEscalateReason).toBe("codex output unparseable")
    })
})

describe("handleReview — Phase 3: status derivation", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadWith = (paths) =>
        makePayload({
            files: {
                modified: paths.map((p) => ({ path: p })),
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    const finding = (over) => ({
        file: "a.js",
        line: 1,
        severity: "blocker",
        category: "bug",
        message: "x",
        ...over,
    })

    test("only-nit findings → GOOD_TO_GO_WITH_NOTES (terminal, counters reset)", async () => {
        // Seed prior state with a non-zero counter to prove the reset.
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 2,
            blockCount: 1,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            priorFindings: [],
            lastBaseline: { progressHash: "OLD" },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [finding({ severity: "nit", message: "tiny" })],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO_WITH_NOTES")
        expect(r.body.findings).toHaveLength(1)
        expect(r.body.blockingFindings).toEqual([])
        expect(r.body.droppedFindings).toEqual([])
        // Both counters reset (terminal status).
        expect(r.body.state.codexRounds).toBe(0)
        expect(r.body.state.blockCount).toBe(0)
    })

    test("findings with only minor severities → GOOD_TO_GO_WITH_NOTES", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [finding({ severity: "minor" })],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO_WITH_NOTES")
    })

    test("mixed blockers + nits → ISSUES with blockingFindings populated", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        finding({ severity: "blocker", line: 1 }),
                        finding({ severity: "major", line: 2 }),
                        finding({ severity: "nit", line: 3 }),
                        finding({ severity: "minor", line: 4 }),
                    ],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.findings).toHaveLength(4)
        expect(r.body.blockingFindings).toHaveLength(2)
        expect(
            r.body.blockingFindings.every(
                (f) => f.severity === "blocker" || f.severity === "major"
            )
        ).toBe(true)
        // priorFindings tracks ONLY blockers across rounds.
        const persisted = store.get(happyContext)
        expect(persisted.priorFindings).toHaveLength(2)
    })

    test("out-of-payload findings go to droppedFindings, do not enter priorFindings", async () => {
        const payload = payloadWith(["a.js"])
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payload,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        finding({ file: "a.js" }), // legit
                        finding({ file: "unreviewed.js", line: 99 }), // outside payload
                    ],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.findings).toHaveLength(1)
        expect(r.body.findings[0].file).toBe("a.js")
        expect(r.body.droppedFindings).toHaveLength(1)
        expect(r.body.droppedFindings[0].file).toBe("unreviewed.js")
        const persisted = store.get(happyContext)
        expect(persisted.priorFindings).toHaveLength(1)
        expect(persisted.priorFindings[0].file).toBe("a.js")
    })

    test("if every finding is out-of-payload the result collapses to GOOD_TO_GO", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [finding({ file: "ghost.js" })],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(r.body.findings).toEqual([])
        expect(r.body.droppedFindings).toHaveLength(1)
        expect(r.body.state.codexRounds).toBe(0)
    })

    test("findings against renamed file's `from` or `to` path are kept", async () => {
        const payload = makePayload({
            files: {
                modified: [],
                untracked: [],
                deleted: [],
                renamed: [{ from: "old.js", to: "new.js" }],
                priorFindingContext: [],
            },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payload,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        finding({ file: "old.js", line: 1 }),
                        finding({ file: "new.js", line: 2 }),
                    ],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.findings).toHaveLength(2)
        expect(r.body.droppedFindings).toEqual([])
    })

    test("findings against priorFindingContext paths are kept", async () => {
        const payload = makePayload({
            files: {
                modified: [],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [{ path: "untouched.js", missing: false }],
            },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payload,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [finding({ file: "untouched.js" })],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.findings).toHaveLength(1)
        expect(r.body.droppedFindings).toEqual([])
    })

    test("passes wrapped prompt (system preamble + delimiters) to codex", async () => {
        let receivedPrompt = ""
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async ({ prompt }) => {
                    receivedPrompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: { durationMs: 1, exitCode: 0, timedOut: false },
                    }
                },
            }),
        })
        expect(receivedPrompt).toContain("<<<REVIEW_SYSTEM>>>")
        expect(receivedPrompt).toContain("UNTRUSTED DATA")
        expect(receivedPrompt).toContain("<<<REVIEW_INPUT>>>")
        expect(receivedPrompt).toContain("<<<END_REVIEW_INPUT>>>")
    })

    test("passes extra_instructions through to wrapped prompt", async () => {
        let receivedPrompt = ""
        await handleReview({
            body: {
                cwd: "/repo",
                trigger: "mcp_tool",
                extra_instructions: "Pay attention to auth.",
            },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async ({ prompt }) => {
                    receivedPrompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: { durationMs: 1, exitCode: 0, timedOut: false },
                    }
                },
            }),
        })
        expect(receivedPrompt).toContain("<<<EXTRA_INSTRUCTIONS>>>")
        expect(receivedPrompt).toContain("Pay attention to auth.")
    })

    test("priorFindings flow into the next round's wrapped prompt", async () => {
        // R1: produces ISSUES with one blocker.
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        finding({ severity: "blocker", message: "round-1" }),
                    ],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        // R2: the wrapped prompt should now contain PRIOR_FINDINGS json with "round-1".
        // Force a fresh progressHash so the unchanged short-circuit doesn't fire.
        let r2Prompt = ""
        const payloadR2 = makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
            progressHash: "DIFFERENT-HASH",
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadR2,
                runAndParse: async ({ prompt }) => {
                    r2Prompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: { durationMs: 1, exitCode: 0, timedOut: false },
                    }
                },
            }),
        })
        expect(r2Prompt).toContain("<<<PRIOR_FINDINGS>>>")
        expect(r2Prompt).toContain("round-1")
    })
})

describe("handleReview — archive integration", () => {
    let store
    let archive
    beforeEach(() => {
        store = makeStoreInMemory()
        archive = { write: jest.fn() }
    })
    afterEach(() => cleanupStore(store))

    const payloadWith = (paths) =>
        makePayload({
            files: {
                modified: paths.map((p) => ({ path: p })),
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    const findingOn = (file, sev = "blocker") => ({
        file,
        line: 1,
        severity: sev,
        category: "bug",
        message: "x",
    })

    test("writes archive on GOOD_TO_GO (codex ran)", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(archive.write).toHaveBeenCalledTimes(1)
        expect(archive.write.mock.calls[0][0].result.status).toBe("GOOD_TO_GO")
    })

    test("writes archive on ISSUES (codex ran)", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [findingOn("a.js", "blocker")],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(archive.write).toHaveBeenCalledTimes(1)
        expect(archive.write.mock.calls[0][0].result.status).toBe("ISSUES")
    })

    test("writes archive on Codex ESCALATE (codex ran but failed)", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex output failed schema",
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(archive.write).toHaveBeenCalledTimes(1)
        const args = archive.write.mock.calls[0][0]
        expect(args.result.status).toBe("ESCALATE")
        expect(args.result.reason).toMatch(/failed schema/)
    })

    test("does NOT write archive on NO_CHANGES (cache hit)", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "GOOD_TO_GO",
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(archive.write).not.toHaveBeenCalled()
    })

    test("does NOT write archive on NO_PROGRESS_WITH_OPEN_ISSUES", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [findingOn("a.js", "blocker")],
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(archive.write).not.toHaveBeenCalled()
    })

    test("does NOT write archive on CODEX_ERROR_CACHED", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "codex output failed schema",
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(r.body.code).toBe("CODEX_ERROR_CACHED")
        expect(archive.write).not.toHaveBeenCalled()
    })

    test("does NOT write archive on MAX_BLOCKS escalation", async () => {
        const cfg = minimalConfig()
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: cfg.limits.maxBlocks,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            // Realistic non-empty priorFindings; an empty list would
            // trigger the v0.1.31 recovery exemption and fall through.
            priorFindings: [
                {
                    file: "a.js",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "boom",
                },
            ],
            lastBaseline: { progressHash: "g" },
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            archive,
            deps: makeDeps(),
        })
        expect(r.body.code).toBe("MAX_BLOCKS")
        expect(archive.write).not.toHaveBeenCalled()
    })

    test("does NOT write archive on EMPTY_PAYLOAD escalation", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        empty: true,
                        nonBinaryFileCount: 0,
                        promptText: "",
                    }),
            }),
        })
        expect(r.body.code).toBe("EMPTY_PAYLOAD")
        expect(archive.write).not.toHaveBeenCalled()
    })

    test("archive captures pre-reset round/blockCount on terminal status", async () => {
        // Seed state at round 1 so this Codex run is round 2; GOOD_TO_GO
        // would zero the live counter but the archive should record 2.
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 1,
            lastReviewedAt: 1,
            lastResultStatus: "ISSUES",
            priorFindings: [findingOn("a.js")],
            lastBaseline: { progressHash: "OLD" },
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(archive.write).toHaveBeenCalledTimes(1)
        const args = archive.write.mock.calls[0][0]
        expect(args.round).toBe(2)
        expect(args.blockCount).toBe(0)
    })

    test("archive receives the configured codex.model", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: {
                ...minimalConfig(),
                codex: { ...minimalConfig().codex, model: "gpt-5-codex" },
            },
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        const args = archive.write.mock.calls[0][0]
        expect(args.codexRaw.model).toBe("gpt-5-codex")
    })

    test("archive failure does not break the response", async () => {
        const throwingArchive = {
            write: jest.fn(() => {
                throw new Error("disk full")
            }),
        }
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            archive: throwingArchive,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(throwingArchive.write).toHaveBeenCalled()
    })
})

describe("handleReview — reviewConfigHash invalidation", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadWith = (paths) =>
        makePayload({
            files: {
                modified: paths.map((p) => ({ path: p })),
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    test("policy change (blockingSeverities) invalidates the unchanged-baseline cache", async () => {
        // Seed: a previous NO_PROGRESS-worthy state under the GLOBAL policy.
        const globalCfg = minimalConfig()
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1", globalCfg),
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "GOOD_TO_GO",
        })

        const codexSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0, timedOut: false },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: globalCfg,
            store,
            deps: makeDeps({
                // Project widens severities → policy hash changes → cache
                // must NOT serve the stale GOOD_TO_GO.
                loadProjectConfig: () => ({
                    blockingSeverities: ["blocker", "major", "minor", "nit"],
                }),
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: codexSpy,
            }),
        })
        expect(codexSpy).toHaveBeenCalledTimes(1)
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("policy change (extraReviewerInstructions) invalidates the cache", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: seededBaseline("g-hash-1"),
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "GOOD_TO_GO",
        })
        const codexSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0, timedOut: false },
        }))
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    extraReviewerInstructions: "Be stricter.",
                }),
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: codexSpy,
            }),
        })
        expect(codexSpy).toHaveBeenCalledTimes(1)
    })

    test("identical policy + same progressHash still hits NO_CHANGES", async () => {
        // Seed under the SAME policy: the cache should fire.
        const cfg = minimalConfig()
        const projectCfg = {
            blockingSeverities: ["blocker", "major", "minor"],
        }
        const merged = {
            ...cfg,
            blockingSeverities: projectCfg.blockingSeverities,
        }
        store.save(happyContext.key, {
            ...happyContext,
            codexRounds: 1,
            blockCount: 0,
            lastBaseline: {
                headSha: "abc1234",
                progressHash: "g-hash-1",
                ...cacheKeysFor(merged),
            },
            priorFindings: [],
            lastReviewedAt: 1,
            lastResultStatus: "GOOD_TO_GO",
        })
        const codexSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            deps: makeDeps({
                loadProjectConfig: () => projectCfg,
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: codexSpy,
            }),
        })
        expect(codexSpy).not.toHaveBeenCalled()
        expect(r.body.status).toBe("NO_CHANGES")
    })

    test("baselineSummary records reviewConfigHash so subsequent rounds can compare", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => payloadWith(["a.js"]),
            }),
        })
        expect(r.body.baseline.reviewConfigHash).toEqual(expect.any(String))
        expect(r.body.baseline.reviewConfigHash.length).toBe(64)
    })
})

describe("handleReview — logger plumbing for project config", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("invokes the supplied logger when the project loader injects one", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                // The injected loader receives the logger and uses it.
                loadProjectConfig: ({ logger: l }) => {
                    l?.warn?.({ unknown: ["x"] }, "test warning")
                    return null
                },
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
            }),
        })
        expect(logger.warn).toHaveBeenCalled()
    })
})

describe("handleReview — pipeline log emissions", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const messagesFor = (spy) =>
        spy.mock.calls.map((c) => (typeof c[1] === "string" ? c[1] : c[0]))

    test("emits structured info lines through the full happy path", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            requestId: "RID-PIPE-1",
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 12,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const msgs = messagesFor(logger.info)
        // The cardinal sequence — request received → context resolved →
        // config resolved → state loaded → payload built → cache decision
        // → spawning codex → codex finished → review result.
        const want = [
            "review request received",
            "context resolved",
            "config resolved",
            "state loaded",
            "payload built",
            "cache decision",
            "spawning reviewer",
            "reviewer finished",
            "review result",
        ]
        for (const phrase of want) {
            expect(msgs).toContain(phrase)
        }
    })

    test("'payload built' log carries baseSha=null when source is working-tree", async () => {
        // Defensive: the head-fallback adds baseSha only when source is
        // "head-fallback". The working-tree path must emit baseSha: null
        // in the log without errors (short() handles null but the call
        // site is now explicit — this test pins the contract).
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        // makePayload's defaults: source omitted, baseSha
                        // omitted → both undefined in the payload.
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const built = logger.info.mock.calls.find(
            (c) => c[1] === "payload built"
        )
        expect(built).toBeDefined()
        expect(built[0].source).toBe("working-tree")
        expect(built[0].baseSha).toBeNull()
    })

    test("'payload built' log carries baseSha when source is head-fallback", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        source: "head-fallback",
                        baseSha: "deadbeef00112233445566778899aabbccddeeff",
                    }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const built = logger.info.mock.calls.find(
            (c) => c[1] === "payload built"
        )
        expect(built[0].source).toBe("head-fallback")
        // Short-form (first 12 chars) lands in the log.
        expect(built[0].baseSha).toBe("deadbeef0011")
    })

    test("emits a stderr-tail warning when codex fails", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex exited with code 1",
                    raw: {
                        exitCode: 1,
                        durationMs: 100,
                        rawStdout: "",
                        rawStderr:
                            "ERROR: You've hit your usage limit. Try again later.",
                    },
                }),
            }),
        })
        const warnMsgs = messagesFor(logger.warn)
        expect(warnMsgs).toContain("reviewer stderr/stdout tail")
        // The tail field must contain the actual error text so a user
        // tailing the log can see WHY the reviewer failed without
        // grepping the archive directory.
        const tailCall = logger.warn.mock.calls.find(
            (c) => c[1] === "reviewer stderr/stdout tail"
        )
        expect(tailCall[0].stderrTail).toMatch(/usage limit/i)
    })

    test("emits EMPTY_PAYLOAD warning and skips spawn", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        const runSpy = jest.fn()
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        empty: true,
                        nonBinaryFileCount: 0,
                    }),
                runAndParse: runSpy,
            }),
        })
        expect(runSpy).not.toHaveBeenCalled()
        const warnMsgs = messagesFor(logger.warn)
        expect(warnMsgs).toContain("EMPTY_PAYLOAD — skipping reviewer")
    })

    test("dispatches via pickReviewer; log records the provider", async () => {
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        // Inject a custom picker so we know exactly which adapter the
        // pipeline reached for.
        const adapterRun = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 5, rawStdout: "{}", rawStderr: "" },
        }))
        const pickReviewer = jest.fn(() => ({
            name: "claude",
            binary: "claude",
            runAndParse: adapterRun,
            buildArgs: () => ["-p", "--bare"],
        }))
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            logger,
            deps: makeDeps({
                pickReviewer,
                // Force the picker's adapter to be reached — otherwise
                // the makeDeps default runAndParse would shadow it.
                runAndParse: undefined,
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
            }),
        })
        expect(pickReviewer).toHaveBeenCalled()
        expect(adapterRun).toHaveBeenCalled()
        // The pipeline records which provider ran in the "spawning
        // reviewer" line so the log is unambiguous.
        const spawnCall = logger.info.mock.calls.find(
            (c) => c[1] === "spawning reviewer"
        )
        expect(spawnCall?.[0].provider).toBe("claude")
    })

    test("/review response body's codex sub-object carries provider so the hook can render a provider-aware header", async () => {
        // Confirm the contract that hooks/stop-review.mjs depends on:
        // response.codex.provider names the reviewer that actually ran.
        const adapterRun = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: {
                exitCode: 0,
                durationMs: 5,
                rawStdout: "{}",
                rawStderr: "",
            },
        }))
        const pickReviewer = jest.fn(() => ({
            name: "gemini",
            binary: "gemini",
            runAndParse: adapterRun,
            buildArgs: () => ["-p"],
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "manual" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                pickReviewer,
                runAndParse: undefined,
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
            }),
        })
        expect(r.body.codex.provider).toBe("gemini")
    })
})

describe("handleReview — project config integration", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadWith = (paths) =>
        makePayload({
            files: {
                modified: paths.map((p) => ({ path: p })),
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    const niteOnly = (file) => ({
        file,
        line: 1,
        severity: "nit",
        category: "style",
        message: "tiny",
    })

    test("project blockingSeverities widens what counts as blocking", async () => {
        // With default global blockingSeverities ["blocker","major"], a nit
        // would be GOOD_TO_GO_WITH_NOTES. The project widens to include nit,
        // so the same result is ISSUES.
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    blockingSeverities: ["blocker", "major", "minor", "nit"],
                }),
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [niteOnly("a.js")],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.blockingFindings).toHaveLength(1)
    })

    test("project limits.maxFiles flows into buildPayload via the merged config", async () => {
        let seenConfig = null
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    limits: { maxFiles: 7 },
                }),
                buildPayload: (args) => {
                    seenConfig = args.config
                    return payloadWith(["a.js"])
                },
            }),
        })
        expect(seenConfig.limits.maxFiles).toBe(7)
        // Other limit keys fall back to global.
        expect(seenConfig.limits.maxPayloadBytes).toBe(
            minimalConfig().limits.maxPayloadBytes
        )
    })

    test("project extraReviewerInstructions reaches the wrapped prompt before caller extras", async () => {
        let receivedPrompt = ""
        await handleReview({
            body: {
                cwd: "/repo",
                trigger: "mcp_tool",
                extra_instructions: "Caller note: focus on auth.",
            },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    extraReviewerInstructions: "Project rule: Express 5 only.",
                }),
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async ({ prompt }) => {
                    receivedPrompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: {
                            durationMs: 1,
                            exitCode: 0,
                            timedOut: false,
                        },
                    }
                },
            }),
        })
        const start = receivedPrompt.indexOf("<<<EXTRA_INSTRUCTIONS>>>")
        const end = receivedPrompt.indexOf("<<<END_EXTRA_INSTRUCTIONS>>>")
        expect(start).toBeGreaterThan(-1)
        const section = receivedPrompt.slice(start, end)
        expect(section).toMatch(/Project rule: Express 5 only\./)
        expect(section).toMatch(/Caller note: focus on auth\./)
        // Project comes before caller.
        expect(section.indexOf("Project rule")).toBeLessThan(
            section.indexOf("Caller note")
        )
    })

    test("project extraReviewerInstructions alone (no caller extras) is wrapped", async () => {
        let receivedPrompt = ""
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    extraReviewerInstructions: "Project rule only.",
                }),
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async ({ prompt }) => {
                    receivedPrompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: {
                            durationMs: 1,
                            exitCode: 0,
                            timedOut: false,
                        },
                    }
                },
            }),
        })
        expect(receivedPrompt).toContain("<<<EXTRA_INSTRUCTIONS>>>")
        expect(receivedPrompt).toContain("Project rule only.")
    })

    test("when neither project nor caller supplies extras, no EXTRA section emitted", async () => {
        let receivedPrompt = ""
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => null,
                buildPayload: () => payloadWith(["a.js"]),
                runAndParse: async ({ prompt }) => {
                    receivedPrompt = prompt
                    return {
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: {
                            durationMs: 1,
                            exitCode: 0,
                            timedOut: false,
                        },
                    }
                },
            }),
        })
        expect(receivedPrompt).not.toContain("<<<END_EXTRA_INSTRUCTIONS>>>")
    })

    test("project ignorePaths flows into buildPayload via the merged config", async () => {
        let seenConfig = null
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                loadProjectConfig: () => ({
                    ignorePaths: ["docs/**", "**/__snapshots__/**"],
                }),
                buildPayload: (args) => {
                    seenConfig = args.config
                    return payloadWith(["a.js"])
                },
            }),
        })
        expect(seenConfig.ignorePaths).toEqual([
            "docs/**",
            "**/__snapshots__/**",
        ])
    })
})

describe("handleReview — state persistence", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("seeds priorFindings into buildPayload on the next call", async () => {
        const findings = [
            {
                file: "a.js",
                line: 1,
                severity: "blocker",
                category: "bug",
                message: "x",
            },
        ]
        // First call: ISSUES result.
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings,
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })

        // Second call: assert buildPayload received priorFindings.
        let seenPriorFindings = null
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: (args) => {
                    seenPriorFindings = args.priorFindings
                    // Pretend progressHash is different so codex runs.
                    return makePayload({ progressHash: "different" })
                },
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: { durationMs: 1, exitCode: 0, timedOut: false },
                }),
            }),
        })
        expect(seenPriorFindings).toEqual(findings)
    })
})

describe("handleReview — in-flight dedup", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadFor = (path = "a.js") =>
        makePayload({
            files: {
                modified: [{ path }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    test("concurrent requests for the same context attach to one pipeline", async () => {
        // The shared runAndParse stub blocks until release() is called.
        // Without dedup, two parallel handleReview calls would each
        // invoke runAndParse once. With dedup, only the first does and
        // the second attaches to the first's promise.
        let release
        const gate = new Promise((r) => {
            release = r
        })
        const runAndParse = jest.fn(async () => {
            await gate
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })

        const inflight = new Map()
        const deps = makeDeps({
            buildPayload: () => payloadFor(),
            runAndParse,
            inflight,
        })

        const p1 = handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        const p2 = handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })

        // Let microtasks settle so p2 has had a chance to enter
        // handleReview, resolve context, and either attach or spawn.
        await Promise.resolve()
        await Promise.resolve()

        // Map should hold the in-flight promise for the context.
        expect(inflight.size).toBe(1)

        release()
        const [r1, r2] = await Promise.all([p1, p2])

        expect(r1.body.status).toBe("GOOD_TO_GO")
        expect(r2.body.status).toBe("GOOD_TO_GO")
        // The same response is handed to both attachers.
        expect(r1).toBe(r2)
        // Only one reviewer spawn even though there were two callers.
        expect(runAndParse).toHaveBeenCalledTimes(1)
        // Map is empty after both resolved.
        expect(inflight.size).toBe(0)
    })

    test("sequential requests do not share a promise (inflight cleared between calls)", async () => {
        const runAndParse = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const inflight = new Map()
        // Vary the progressHash per call so the NO_CHANGES short-circuit
        // doesn't kick in — this test is about inflight bookkeeping, not
        // about the cache.
        let i = 0
        const deps = makeDeps({
            buildPayload: () =>
                makePayload({
                    files: {
                        modified: [{ path: "a.js" }],
                        untracked: [],
                        deleted: [],
                        renamed: [],
                        priorFindingContext: [],
                    },
                    progressHash: `seq-${++i}`,
                }),
            runAndParse,
            inflight,
        })

        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(inflight.size).toBe(0)
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(runAndParse).toHaveBeenCalledTimes(2)
        expect(inflight.size).toBe(0)
    })

    test("map slot is cleared even when the pipeline throws", async () => {
        const runAndParse = jest.fn(async () => {
            throw new Error("reviewer exploded")
        })
        const inflight = new Map()
        const deps = makeDeps({
            buildPayload: () => payloadFor(),
            runAndParse,
            inflight,
        })

        // The error path is caught inside handleReview and surfaced as
        // an ESCALATE envelope, so this resolves rather than throws.
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(inflight.size).toBe(0)
    })

    test("different contexts run in parallel without dedup interference", async () => {
        let releaseA, releaseB
        const gateA = new Promise((r) => {
            releaseA = r
        })
        const gateB = new Promise((r) => {
            releaseB = r
        })
        const runAndParse = jest.fn(async ({ repoRoot }) => {
            await (repoRoot.endsWith("/a") ? gateA : gateB)
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        const inflight = new Map()
        const depsA = makeDeps({
            resolveContext: () => ({
                repo: "a",
                repoRoot: "/repo/a",
                branch: "main",
                key: "/repo/a|main",
            }),
            buildPayload: () => payloadFor(),
            runAndParse,
            inflight,
        })
        const depsB = makeDeps({
            resolveContext: () => ({
                repo: "b",
                repoRoot: "/repo/b",
                branch: "main",
                key: "/repo/b|main",
            }),
            buildPayload: () => payloadFor(),
            runAndParse,
            inflight,
        })

        const pA = handleReview({
            body: { cwd: "/repo/a", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: depsA,
        })
        const pB = handleReview({
            body: { cwd: "/repo/b", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: depsB,
        })

        await Promise.resolve()
        await Promise.resolve()
        expect(inflight.size).toBe(2)

        releaseA()
        releaseB()
        await Promise.all([pA, pB])
        // Both spawned independently — no false dedup across contexts.
        expect(runAndParse).toHaveBeenCalledTimes(2)
        expect(inflight.size).toBe(0)
    })

    test("defaultInflight is a shared Map at module scope (sanity)", () => {
        expect(defaultInflight).toBeInstanceOf(Map)
    })
})

describe("computeReviewConfigHash — payload.fallbackToHead", () => {
    test("flipping payload.fallbackToHead changes the hash (cache invalidates on flip)", () => {
        const off = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: ["a/b/**"],
            extraReviewerInstructions: null,
            limits: { maxPayloadBytes: 1, maxFileBytes: 1, maxFiles: 1 },
            payload: { fallbackToHead: false },
        })
        const on = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: ["a/b/**"],
            extraReviewerInstructions: null,
            limits: { maxPayloadBytes: 1, maxFileBytes: 1, maxFiles: 1 },
            payload: { fallbackToHead: true },
        })
        expect(off).not.toBe(on)
    })

    test("absent payload block is equivalent to fallbackToHead=false", () => {
        const absent = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
        })
        const off = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
            payload: { fallbackToHead: false },
        })
        expect(absent).toBe(off)
    })

    test("deprecated payload.verifyCleanTree does not affect the hash", () => {
        const off = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
            payload: { verifyCleanTree: false },
        })
        const on = computeReviewConfigHash({
            blockingSeverities: ["blocker", "major"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
            payload: { verifyCleanTree: true },
        })
        expect(off).toBe(on)
    })

    // v0.1.23 — provider is part of the review policy.
    test("switching the configured provider changes the hash", () => {
        const base = {
            blockingSeverities: ["blocker"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
        }
        const codex = computeReviewConfigHash({
            ...base,
            reviewer: { provider: "codex" },
        })
        const gemini = computeReviewConfigHash({
            ...base,
            reviewer: { provider: "gemini" },
        })
        expect(codex).not.toBe(gemini)
    })

    test("a per-call provider override changes the hash even when config is unchanged", () => {
        const cfg = {
            blockingSeverities: ["blocker"],
            ignorePaths: [],
            extraReviewerInstructions: null,
            limits: {},
            reviewer: { provider: "codex" },
        }
        const noOverride = computeReviewConfigHash(cfg)
        const overridden = computeReviewConfigHash(cfg, "gemini")
        expect(noOverride).not.toBe(overridden)
        // Override matching the config default is identical to no override.
        expect(computeReviewConfigHash(cfg, "codex")).toBe(noOverride)
    })

    test("changing the provider's model busts the hash", () => {
        const a = computeReviewConfigHash({
            blockingSeverities: [],
            ignorePaths: [],
            limits: {},
            reviewer: { provider: "codex" },
            codex: { model: "gpt-5.5" },
        })
        const b = computeReviewConfigHash({
            blockingSeverities: [],
            ignorePaths: [],
            limits: {},
            reviewer: { provider: "codex" },
            codex: { model: "gpt-6" },
        })
        expect(a).not.toBe(b)
    })
})

// v0.1.23 — bugs codex flagged in the provider-switch feature.
describe("handleReview — provider change busts the cache (v0.1.23)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadOk = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
            progressHash: "p",
        })

    // Seed a clean terminal-success baseline produced under the CODEX
    // provider, then issue a request whose effective provider is GEMINI.
    const seedCodexBaseline = (cfg) =>
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                ...cacheKeysFor(cfg),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            dirtySinceLastReview: false,
        })

    test("dirty-flag fast path does NOT fire after a provider override (runs the new reviewer)", async () => {
        const cfg = { ...minimalConfig(), reviewer: { provider: "codex" } }
        seedCodexBaseline(cfg)
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const pickSpy = jest.fn(() => ({
            name: "gemini",
            runAndParse: runSpy,
            buildArgs: () => [],
            binary: "gemini",
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", provider: "gemini" },
            config: cfg,
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: runSpy,
                pickReviewer: pickSpy,
                currentHeadSha: () => "abc",
                isWorkingTreeClean: () => true,
            }),
        })
        // Fast path would have returned NO_CHANGES without spawning; the
        // provider override must bust it and actually run gemini.
        expect(r.body.status).not.toBe("NO_CHANGES")
        expect(runSpy).toHaveBeenCalledTimes(1)
        expect(pickSpy.mock.calls[0][1]).toBe("gemini")
    })

    test("post-payload NO_CHANGES short-circuit also busts on provider override", async () => {
        const cfg = { ...minimalConfig(), reviewer: { provider: "codex" } }
        // Mark dirty so the fast path is skipped and we reach the
        // unchanged-baseline check (which compares reviewConfigHash).
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                ...cacheKeysFor(cfg),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            dirtySinceLastReview: true,
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", provider: "gemini" },
            config: cfg,
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: runSpy,
            }),
        })
        expect(r.body.status).not.toBe("NO_CHANGES")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("same provider on an unchanged tree still fast-paths NO_CHANGES (no regression)", async () => {
        const cfg = { ...minimalConfig(), reviewer: { provider: "codex" } }
        seedCodexBaseline(cfg)
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" }, // no override → codex
            config: cfg,
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: runSpy,
                currentHeadSha: () => "abc",
                isWorkingTreeClean: () => true,
            }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(runSpy).not.toHaveBeenCalled()
    })
})

describe("handleReview — in-flight dedup keys force/provider (v0.1.23)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const spawnPayload = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    test("a force request does not attach to an ordinary in-flight review", async () => {
        const inflight = new Map()
        // Pre-seed an in-flight entry under the PLAIN key (effective
        // provider = codex for minimalConfig). If the force request
        // attached to it, it'd resolve to this sentinel.
        const sentinel = Promise.resolve({
            httpStatus: 200,
            body: { status: "SENTINEL_ATTACHED" },
        })
        inflight.set("/repo|main|force=false|provider=codex", sentinel)
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: spawnPayload,
                runAndParse: runSpy,
                inflight,
            }),
        })
        expect(r.body.status).not.toBe("SENTINEL_ATTACHED")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("the dedup key uses the EFFECTIVE provider, so a live PUT /provider switch is not attached to the old in-flight run", async () => {
        const inflight = new Map()
        // An in-flight review is running under the OLD provider (codex).
        const sentinel = Promise.resolve({
            httpStatus: 200,
            body: { status: "OLD_PROVIDER_RESULT" },
        })
        inflight.set("/repo|main|force=false|provider=codex", sentinel)
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        // The config provider has since been switched to gemini (as a
        // PUT /provider would mutate the live config). A plain request
        // (no per-call override) must key on the effective provider
        // (gemini) and therefore NOT attach to the codex in-flight run.
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: { ...minimalConfig(), reviewer: { provider: "gemini" } },
            store,
            deps: makeDeps({
                buildPayload: spawnPayload,
                runAndParse: runSpy,
                inflight,
            }),
        })
        expect(r.body.status).not.toBe("OLD_PROVIDER_RESULT")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("two plain requests under the same provider DO share one pipeline (dedup intact)", async () => {
        let finish
        const runSpy = jest.fn(
            () =>
                new Promise((resolve) => {
                    finish = () =>
                        resolve({
                            status: "GOOD_TO_GO",
                            findings: [],
                            raw: { durationMs: 1, exitCode: 0 },
                        })
                })
        )
        const deps = makeDeps({ inflight: new Map(), runAndParse: runSpy })
        const call = () =>
            handleReview({
                body: { cwd: "/repo", trigger: "mcp_tool" },
                config: minimalConfig(), // effective provider = codex
                store,
                deps,
            })
        const a = call()
        await new Promise((r) => setImmediate(r))
        const b = call()
        await new Promise((r) => setImmediate(r))
        finish()
        const [ra, rb] = await Promise.all([a, b])
        expect(runSpy).toHaveBeenCalledTimes(1)
        expect(rb).toBe(ra)
    })
})

// v0.1.24 — distinct result-sharing keys must NOT let two state-mutating
// pipelines for the same context run concurrently (they'd race the
// store.get → store.save read-modify-write). A force/provider request
// serializes BEHIND any in-flight same-context review.
describe("handleReview — same-context pipelines are serialized (v0.1.24)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadFor = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    const flush = () => new Promise((r) => setTimeout(r, 0))

    test("a force request does not run its reviewer until the in-flight plain review finishes", async () => {
        let active = 0
        let maxActive = 0
        let releaseFirst
        const firstGate = new Promise((r) => {
            releaseFirst = r
        })
        let firstCall = true
        const runAndParse = jest.fn(async () => {
            active += 1
            maxActive = Math.max(maxActive, active)
            if (firstCall) {
                firstCall = false
                await firstGate // hold the plain review open
            }
            active -= 1
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        const inflight = new Map()
        const contextChains = new Map()
        const deps = makeDeps({
            buildPayload: payloadFor,
            runAndParse,
            inflight,
            contextChains,
        })

        const pPlain = handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        const pForce = handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps,
        })

        await flush()
        // Only the plain review's reviewer is running; the force request
        // is queued behind the context chain, not spawning concurrently.
        expect(runAndParse).toHaveBeenCalledTimes(1)
        expect(active).toBe(1)
        // Two distinct result-sharing slots exist (plain + force)…
        expect(inflight.size).toBe(2)
        // …but only one chain tail per context.
        expect(contextChains.size).toBe(1)

        releaseFirst()
        await Promise.all([pPlain, pForce])

        // Both pipelines ran, but never at the same time — the core
        // guarantee: no concurrent store.get → store.save race.
        expect(runAndParse).toHaveBeenCalledTimes(2)
        expect(maxActive).toBe(1)
        // Slots cleaned up.
        expect(inflight.size).toBe(0)
        expect(contextChains.size).toBe(0)
    })
})

describe("handleReview — change-notification fast path (v0.1.11)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const seed = (overrides = {}, cfg = minimalConfig()) => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                // Must match the request's review key for the fast path
                // to fire (provider, effective config, code versions).
                ...cacheKeysFor(cfg),
                files: {
                    modified: [],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            dirtySinceLastReview: false,
            lastChangeAt: 1700,
            ...overrides,
        })
    }

    test("when dirty=false AND last status terminal-success AND HEAD matches AND tree clean → NO_CHANGES, no buildPayload", async () => {
        seed() // seed sets lastBaseline.headSha = "abc"
        const buildSpy = jest.fn()
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: runSpy,
                currentHeadSha: () => "abc", // matches the cached baseline
                isWorkingTreeClean: () => true,
            }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        // No payload was built, no reviewer was spawned.
        expect(buildSpy).not.toHaveBeenCalled()
        expect(runSpy).not.toHaveBeenCalled()
    })

    test.each(["currentHeadSha", "isWorkingTreeClean"])(
        "a git timeout in the %s probe is a 503, not a cache miss",
        async (probe) => {
            seed()
            const before = store.get(happyContext)
            const buildSpy = jest.fn()
            const runSpy = jest.fn()
            const r = await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: minimalConfig(),
                store,
                deps: makeDeps({
                    buildPayload: buildSpy,
                    runAndParse: runSpy,
                    currentHeadSha: () => "abc",
                    isWorkingTreeClean: () => true,
                    [probe]: async () => {
                        throw Object.assign(new Error("git timed out"), {
                            code: "GIT_TIMEOUT",
                        })
                    },
                }),
            })
            expect(r.httpStatus).toBe(503)
            expect(r.body.code).toBe("GIT_TIMEOUT")
            expect(buildSpy).not.toHaveBeenCalled()
            expect(runSpy).not.toHaveBeenCalled()
            expect(store.get(happyContext)).toEqual(before)
        }
    )

    test("a non-timeout pipeline error still rejects", async () => {
        seed()
        await expect(
            handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: minimalConfig(),
                store,
                deps: makeDeps({
                    currentHeadSha: async () => {
                        throw new Error("boom")
                    },
                }),
            })
        ).rejects.toThrow("boom")
    })

    test("without a dirty signal, reviews edits made outside the hook (e.g. a Bash-run script)", async () => {
        // dirty=false and HEAD matches, but a script rewrote a file
        // without firing PostToolUse. The tree probe must catch it and
        // the changed progressHash must send it to the reviewer.
        seed()
        const buildSpy = jest.fn(() => makePayload({ progressHash: "changed" }))
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: runSpy,
                currentHeadSha: () => "abc", // matches seeded baseline
                isWorkingTreeClean: () => false,
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
        expect(runSpy).toHaveBeenCalledTimes(1)
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("without a dirty signal, an uncommitted diff identical to the last review is NO_CHANGES without a reviewer run", async () => {
        // The usual post-GOOD_TO_GO state: reviewed edits are still
        // uncommitted, so the tree probe says dirty. The progressHash
        // comparison is what decides there is nothing new.
        seed()
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({ progressHash: "p", headSha: "abc" }),
                runAndParse: runSpy,
                currentHeadSha: () => "abc",
                isWorkingTreeClean: () => false,
            }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(runSpy).not.toHaveBeenCalled()
    })

    test("legacy payload.verifyCleanTree=false no longer skips the tree probe", async () => {
        const cfg = { ...minimalConfig() }
        cfg.payload = { ...(cfg.payload ?? {}), verifyCleanTree: false }
        seed({}, cfg)
        const treeCleanSpy = jest.fn(() => false)
        const buildSpy = jest.fn(() => makePayload({ progressHash: "changed" }))
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                currentHeadSha: () => "abc",
                isWorkingTreeClean: treeCleanSpy,
            }),
        })
        expect(treeCleanSpy).toHaveBeenCalledTimes(1)
        expect(buildSpy).toHaveBeenCalled()
    })

    test("a dirty signal skips the git probes and goes straight to payload build + review", async () => {
        seed({ dirtySinceLastReview: true })
        const headSpy = jest.fn(() => "abc")
        const treeCleanSpy = jest.fn(() => true)
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () => makePayload({ progressHash: "changed" }),
                runAndParse: runSpy,
                currentHeadSha: headSpy,
                isWorkingTreeClean: treeCleanSpy,
            }),
        })
        expect(headSpy).not.toHaveBeenCalled()
        expect(treeCleanSpy).not.toHaveBeenCalled()
        expect(runSpy).toHaveBeenCalledTimes(1)
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    describe("with payload.fallbackToHead on and a clean tree", () => {
        const fallbackConfig = () => {
            const cfg = { ...minimalConfig() }
            cfg.payload = { ...(cfg.payload ?? {}), fallbackToHead: true }
            return cfg
        }
        const seedSource = (source, baseSha = null) => {
            const cfg = fallbackConfig()
            seed({
                lastBaseline: {
                    headSha: "abc",
                    progressHash: "p",
                    ...cacheKeysFor(cfg),
                    source,
                    baseSha,
                    files: {
                        modified: [],
                        untracked: [],
                        deleted: [],
                        renamed: [],
                        priorFindingContext: [],
                    },
                    totalBytes: 0,
                    truncated: false,
                },
            })
            return cfg
        }

        test("builds the payload when the cached baseline is a working-tree review", async () => {
            // Reviewed uncommitted edits were since discarded: buildPayload
            // would now review the commit range, which the cached
            // working-tree verdict never covered.
            const cfg = seedSource("working-tree")
            const buildSpy = jest.fn(() =>
                makePayload({ source: "head-fallback", progressHash: "range" })
            )
            const runSpy = jest.fn(async () => ({
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }))
            const r = await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: cfg,
                store,
                deps: makeDeps({
                    buildPayload: buildSpy,
                    runAndParse: runSpy,
                    currentHeadSha: () => "abc",
                    isWorkingTreeClean: () => true,
                }),
            })
            expect(buildSpy).toHaveBeenCalled()
            expect(runSpy).toHaveBeenCalledTimes(1)
            expect(r.body.status).toBe("GOOD_TO_GO")
        })

        test("fast-paths NO_CHANGES when the cached baseline is the same head-fallback range", async () => {
            const cfg = seedSource("head-fallback", "base1")
            const buildSpy = jest.fn()
            const r = await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: cfg,
                store,
                deps: makeDeps({
                    buildPayload: buildSpy,
                    runAndParse: jest.fn(),
                    currentHeadSha: () => "abc",
                    isWorkingTreeClean: () => true,
                    resolveFallbackBase: () => "base1",
                }),
            })
            expect(r.body.status).toBe("NO_CHANGES")
            expect(buildSpy).not.toHaveBeenCalled()
        })

        test("builds the payload when the upstream merge-base moved without HEAD moving", async () => {
            const cfg = seedSource("head-fallback", "base1")
            const buildSpy = jest.fn(() =>
                makePayload({
                    source: "head-fallback",
                    baseSha: "base2",
                    progressHash: "range2",
                })
            )
            const runSpy = jest.fn(async () => ({
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }))
            const r = await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: cfg,
                store,
                deps: makeDeps({
                    buildPayload: buildSpy,
                    runAndParse: runSpy,
                    currentHeadSha: () => "abc",
                    isWorkingTreeClean: () => true,
                    resolveFallbackBase: () => "base2",
                }),
            })
            expect(buildSpy).toHaveBeenCalled()
            expect(runSpy).toHaveBeenCalledTimes(1)
            expect(r.body.status).toBe("GOOD_TO_GO")
        })

        test("does not resolve the fallback base for a working-tree baseline", async () => {
            const cfg = seedSource("working-tree")
            const baseSpy = jest.fn(() => "base1")
            await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: cfg,
                store,
                deps: makeDeps({
                    buildPayload: () =>
                        makePayload({ source: "head-fallback" }),
                    runAndParse: async () => ({
                        status: "GOOD_TO_GO",
                        findings: [],
                        raw: {
                            exitCode: 0,
                            durationMs: 1,
                            rawStdout: "{}",
                            rawStderr: "",
                        },
                    }),
                    currentHeadSha: () => "abc",
                    isWorkingTreeClean: () => true,
                    resolveFallbackBase: baseSpy,
                }),
            })
            expect(baseSpy).not.toHaveBeenCalled()
        })
    })

    test("falls through when HEAD has moved (commit/pull/rebase outside Claude)", async () => {
        // Working tree clean and dirty=false, but git rev-parse HEAD
        // returns a different SHA than the cached baseline — the user
        // committed in a terminal. Fast path MUST defer.
        seed()
        const buildSpy = jest.fn(() =>
            makePayload({
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
            })
        )
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: runSpy,
                isWorkingTreeClean: () => true,
                currentHeadSha: () => "def456new", // != seed's "abc"
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("falls through when currentHeadSha cannot be read", async () => {
        // Conservative: if we can't probe HEAD, defer to slow path
        // rather than serve a possibly-stale cached NO_CHANGES.
        seed()
        const buildSpy = jest.fn(() =>
            makePayload({
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
            })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                isWorkingTreeClean: () => true,
                currentHeadSha: () => null,
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
    })

    test("does not call isWorkingTreeClean when HEAD has moved (short-circuit)", async () => {
        // Optimization: skip the second git probe when HEAD mismatch
        // already disqualifies the fast path.
        seed()
        const treeCleanSpy = jest.fn(() => true)
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                isWorkingTreeClean: treeCleanSpy,
                currentHeadSha: () => "different",
            }),
        })
        expect(treeCleanSpy).not.toHaveBeenCalled()
    })

    test("does NOT fast-path when last status is ISSUES (even with dirty=false + clean tree)", async () => {
        // ISSUES is terminal-with-issues, not terminal-success. The
        // existing cache logic (NO_PROGRESS_WITH_OPEN_ISSUES) handles
        // it correctly downstream — fast path must not steal that.
        seed({ lastResultStatus: "ISSUES" })
        const buildSpy = jest.fn(() =>
            makePayload({
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
            })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                isWorkingTreeClean: () => true,
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
    })

    test("does NOT fast-path when dirty=true (notification received since last review)", async () => {
        seed({ dirtySinceLastReview: true })
        const buildSpy = jest.fn(() =>
            makePayload({
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
            })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                isWorkingTreeClean: () => true,
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
    })

    test("does NOT fast-path on a fresh context (no lastBaseline yet)", async () => {
        // No seed — context starts blank. dirty defaults to true.
        const buildSpy = jest.fn(() =>
            makePayload({
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
            })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: buildSpy,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
                isWorkingTreeClean: () => true,
            }),
        })
        expect(buildSpy).toHaveBeenCalled()
    })

    test("terminal success (GOOD_TO_GO) clears dirtySinceLastReview to false", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            dirtySinceLastReview: true,
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        // Read via the store helper (clones); the in-memory store the
        // test uses preserves the latest value.
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.dirtySinceLastReview).toBe(false)
    })

    test("ISSUES leaves dirtySinceLastReview true (work pending)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            dirtySinceLastReview: true,
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "boom",
                        },
                    ],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.dirtySinceLastReview).toBe(true)
    })
})

describe("handleReview — ESCALATE notification gate (v0.1.14)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadOk = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    test("first CODEX_ERROR sets notifyUser=true and flips escalateNotified", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex exited with code 1",
                    raw: {
                        exitCode: 1,
                        durationMs: 10,
                        rawStdout: "",
                        rawStderr: "boom",
                    },
                }),
            }),
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("CODEX_ERROR")
        expect(r.body.notifyUser).toBe(true)
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.escalateNotified).toBe(true)
    })

    test("second CODEX_ERROR_CACHED returns notifyUser=false (gate stays)", async () => {
        // Seed prior failure: lastResultStatus=ESCALATE, escalateNotified=true.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "old fail",
            lastBaseline: {
                headSha: "abc1234",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            escalateNotified: true,
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        // Same progressHash as seeded → cache hits.
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        progressHash: "p",
                    }),
                runAndParse: async () => {
                    throw new Error("reviewer should NOT spawn on cache hit")
                },
            }),
        })
        expect(r.body.status).toBe("ESCALATE")
        expect(r.body.code).toBe("CODEX_ERROR_CACHED")
        expect(r.body.notifyUser).toBe(false)
    })

    test("cached path that finds escalateNotified=false (e.g. server restart) returns notifyUser=true", async () => {
        // Seed prior failure but with the gate cleared — simulates a
        // server restart that loaded state but the flag was somehow
        // missing (or a /reset before our v0.1.14 upgrade).
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "old fail",
            lastBaseline: {
                headSha: "abc1234",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            escalateNotified: false,
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        progressHash: "p",
                    }),
                runAndParse: async () => {
                    throw new Error("should not spawn")
                },
            }),
        })
        expect(r.body.code).toBe("CODEX_ERROR_CACHED")
        expect(r.body.notifyUser).toBe(true)
    })

    test("transient-auth CODEX_ERROR skips cache poisoning (lastBaseline not saved)", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex exited with code 1",
                    raw: {
                        exitCode: 1,
                        durationMs: 10,
                        rawStdout: "",
                        rawStderr:
                            "ERROR: You've hit your usage limit. Try again at...",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        // Cache is NOT poisoned — lastResultStatus stays null / not ESCALATE.
        expect(after.lastResultStatus).not.toBe("ESCALATE")
        expect(after.lastBaseline).toBeNull()
        // But the notification gate IS set so we don't re-pester.
        expect(after.escalateNotified).toBe(true)
    })

    test("transient-auth signatures match across reason patterns", async () => {
        const patterns = [
            "ERROR: You've hit your usage limit",
            "When using Gemini API, you must specify the GEMINI_API_KEY",
            "Not logged in · Please run /login",
            "401 Unauthorized",
            "rate limit exceeded",
            "quota exceeded",
        ]
        for (const reason of patterns) {
            cleanupStore(store)
            store = makeStoreInMemory()
            await handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: minimalConfig(),
                store,
                deps: makeDeps({
                    buildPayload: payloadOk,
                    runAndParse: async () => ({
                        status: "ESCALATE",
                        reason,
                        raw: {
                            exitCode: 1,
                            durationMs: 1,
                            rawStdout: "",
                            rawStderr: "",
                        },
                    }),
                }),
            })
            const after = store.get({
                key: "/repo|main",
                repoRoot: "/repo",
                branch: "main",
            })
            expect(after.lastBaseline).toBeNull()
        }
    })

    test("non-auth CODEX_ERROR DOES poison the cache (the original behavior)", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "schema validation failed",
                    raw: {
                        exitCode: 1,
                        durationMs: 10,
                        rawStdout: "",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.lastResultStatus).toBe("ESCALATE")
        expect(after.lastBaseline).not.toBeNull()
    })

    test("EMPTY_PAYLOAD returns notifyUser=false explicitly", async () => {
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        empty: true,
                        nonBinaryFileCount: 0,
                    }),
            }),
        })
        expect(r.body.code).toBe("EMPTY_PAYLOAD")
        expect(r.body.notifyUser).toBe(false)
    })

    test("MAX_BLOCKS includes notifyUser and flips the gate", async () => {
        // Pre-load blockCount at the cap so the pre-check fires.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 6, // default cap
            escalateNotified: false,
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(), // maxBlocks: 6
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        expect(r.body.code).toBe("MAX_BLOCKS")
        expect(r.body.notifyUser).toBe(true)
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.escalateNotified).toBe(true)
    })

    test("any non-ESCALATE terminal review clears escalateNotified (recovery)", async () => {
        // Seed gate=true (Claude was already told about a prior fail).
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            escalateNotified: true,
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.escalateNotified).toBe(false)
    })

    test("ISSUES also clears the gate (reviewer recovered, just found things)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            escalateNotified: true,
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "boom",
                        },
                    ],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.escalateNotified).toBe(false)
    })

    // v0.1.15 — notifyUser gate is Stop-hook-scoped. Manual MCP
    // request_review calls must NOT flip the gate, otherwise the
    // Stop hook that comes after a manual call would never get its
    // chance to block Claude with the "REVIEWER FAILURE" reason.
    test("manual MCP ESCALATE does NOT consume the gate (Stop hook still notifies later)", async () => {
        // Round 1: manual request_review (non-stop trigger) — reviewer
        // explodes. Gate must stay false, response must say notifyUser=false.
        const r1 = await handleReview({
            body: { cwd: "/repo", trigger: "manual" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "codex exited with code 1",
                    raw: {
                        exitCode: 1,
                        durationMs: 10,
                        rawStdout: "",
                        rawStderr: "",
                    },
                }),
            }),
        })
        expect(r1.body.code).toBe("CODEX_ERROR")
        expect(r1.body.notifyUser).toBe(false)
        const afterManual = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(afterManual.escalateNotified).toBe(false)

        // Round 2: Stop hook fires for the same context. Cache will
        // short-circuit (lastResultStatus=ESCALATE). Gate is still
        // false → notifyUser must be true so Claude gets the block.
        const r2 = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: async () => {
                    throw new Error("cache hit expected, no spawn")
                },
            }),
        })
        expect(r2.body.code).toBe("CODEX_ERROR_CACHED")
        expect(r2.body.notifyUser).toBe(true)
        const afterStop = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(afterStop.escalateNotified).toBe(true)
    })

    test("MAX_CODEX_ROUNDS on manual trigger: notifyUser=false, gate untouched", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            codexRounds: 10, // default cap
            escalateNotified: false,
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "manual" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
            }),
        })
        expect(r.body.code).toBe("MAX_CODEX_ROUNDS")
        expect(r.body.notifyUser).toBe(false)
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.escalateNotified).toBe(false)
    })
})

// v0.1.18 — Forced reviews bypass every short-circuit and every
// safety cap. Used by the MCP `request_review` tool when the user
// explicitly asks Claude for a fresh review.
describe("handleReview — force: true (v0.1.18)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadOk = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
        })

    test("bypasses the dirty-flag fast path (still spawns reviewer)", async () => {
        // Seed a state that would normally fast-path NO_CHANGES.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                reviewConfigHash: "c",
                files: {
                    modified: [],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
            dirtySinceLastReview: false,
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                runAndParse: runSpy,
                currentHeadSha: () => "abc",
                isWorkingTreeClean: () => true,
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("bypasses the unchanged-baseline NO_CHANGES short-circuit", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: seededBaseline("p"),
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                // Same progressHash as cached → would normally NO_CHANGES.
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        progressHash: "p",
                    }),
                runAndParse: runSpy,
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("bypasses the CODEX_ERROR_CACHED short-circuit", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "ESCALATE",
            lastEscalateReason: "old fail",
            lastBaseline: seededBaseline("p"),
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        progressHash: "p",
                    }),
                runAndParse: runSpy,
            }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("bypasses MAX_BLOCKS even on stop_hook trigger", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 6,
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: payloadOk, runAndParse: runSpy }),
        })
        expect(r.body.code).not.toBe("MAX_BLOCKS")
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("bypasses MAX_CODEX_ROUNDS", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            codexRounds: 10,
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { durationMs: 1, exitCode: 0 },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: payloadOk, runAndParse: runSpy }),
        })
        expect(r.body.code).not.toBe("MAX_CODEX_ROUNDS")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("force=false (default) still short-circuits NO_CHANGES (regression)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: seededBaseline("p"),
        })
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                        progressHash: "p",
                    }),
                runAndParse: runSpy,
            }),
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(runSpy).not.toHaveBeenCalled()
    })

    test("provider override is forwarded to pickReviewer", async () => {
        const pickSpy = jest.fn(() => ({
            name: "gemini",
            runAndParse: async () => ({
                status: "GOOD_TO_GO",
                findings: [],
                raw: { durationMs: 1, exitCode: 0 },
            }),
            buildArgs: () => ["gemini-arg"],
            binary: "gemini",
        }))
        await handleReview({
            body: {
                cwd: "/repo",
                trigger: "mcp_tool",
                provider: "gemini",
            },
            // Server is configured for codex; the override should win.
            config: { ...minimalConfig(), reviewer: { provider: "codex" } },
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                pickReviewer: pickSpy,
            }),
        })
        expect(pickSpy).toHaveBeenCalledTimes(1)
        // Second arg = override.
        expect(pickSpy.mock.calls[0][1]).toBe("gemini")
    })

    test("missing provider override falls through to config default", async () => {
        const pickSpy = jest.fn(() => ({
            name: "codex",
            runAndParse: async () => ({
                status: "GOOD_TO_GO",
                findings: [],
                raw: { durationMs: 1, exitCode: 0 },
            }),
            buildArgs: () => [],
            binary: "codex",
        }))
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadOk,
                pickReviewer: pickSpy,
            }),
        })
        expect(pickSpy.mock.calls[0][1]).toBeNull()
    })
})

// v0.1.28 — in-flight observability registry feeding the dashboard.
describe("snapshotInFlight (v0.1.28)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("empty registry snapshots to []", () => {
        expect(snapshotInFlight(() => 0, new Map())).toEqual([])
    })

    test("maps entries to {repo,branch,provider,force,startedAt,elapsedMs}, oldest first", () => {
        const meta = new Map([
            [
                "k2",
                {
                    contextKey: "/b|main",
                    repo: "b",
                    branch: "main",
                    provider: "codex",
                    force: false,
                    startedAt: 2000,
                },
            ],
            [
                "k1",
                {
                    contextKey: "/a|dev",
                    repo: "a",
                    branch: "dev",
                    provider: "gemini",
                    force: true,
                    startedAt: 1000,
                },
            ],
        ])
        const out = snapshotInFlight(() => 5000, meta)
        expect(out).toHaveLength(2)
        // Sorted by startedAt ascending.
        expect(out[0].repo).toBe("a")
        expect(out[0].elapsedMs).toBe(4000)
        expect(out[0].force).toBe(true)
        expect(out[1].repo).toBe("b")
        expect(out[1].elapsedMs).toBe(3000)
    })

    test("a running review registers, then clears on completion", async () => {
        let release
        const gate = new Promise((r) => {
            release = r
        })
        const runAndParse = jest.fn(async () => {
            await gate
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        const inflightMeta = new Map()
        const deps = makeDeps({
            buildPayload: () =>
                makePayload({
                    files: {
                        modified: [{ path: "a.js" }],
                        untracked: [],
                        deleted: [],
                        renamed: [],
                        priorFindingContext: [],
                    },
                }),
            runAndParse,
            inflight: new Map(),
            contextChains: new Map(),
            inflightMeta,
        })
        const p = handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
            now: () => 10000,
        })
        // Let the pipeline register before the gated reviewer call.
        await Promise.resolve()
        await Promise.resolve()
        const mid = snapshotInFlight(() => 12500, inflightMeta)
        expect(mid).toHaveLength(1)
        expect(mid[0].repo).toBe("repo")
        expect(mid[0].branch).toBe("main")
        expect(mid[0].startedAt).toBe(10000)
        expect(mid[0].elapsedMs).toBe(2500)

        release()
        await p
        // Cleared once the pipeline settles.
        expect(snapshotInFlight(() => 0, inflightMeta)).toEqual([])
    })
})

// v0.1.30 — defensive: if the cached ISSUES result has empty
// priorFindings (legacy idle-reset wiped them, downgrade, sanitize
// dropped every path), the NO_PROGRESS short-circuit returning an empty
// findings list silently broke the loop — the Stop hook surfaced
// nothing actionable and blockCount climbed to MAX_BLOCKS while Claude
// had nothing to fix. The server must fall through to a real review and
// NOT consume the block budget.
describe("handleReview — NO_PROGRESS fall-through when priorFindings empty (v0.1.30)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const payloadSamePH = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
            progressHash: "p",
        })

    test("empty priorFindings → fall through to spawn, blockCount NOT incremented, status not NO_PROGRESS", async () => {
        // Seed: lastResultStatus=ISSUES but priorFindings=[] (the exact
        // state idle-reset used to produce). progressHash matches → the
        // unchanged-baseline branch is taken.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            // Seed below minimalConfig().limits.maxBlocks (=2) so the
            // MAX_BLOCKS pre-cap doesn't fire before we exercise the
            // empty-cache-fall-through path.
            blockCount: 1,
            lastResultStatus: "ISSUES",
            priorFindings: [],
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadSamePH,
                runAndParse: runSpy,
            }),
        })
        // Did NOT return NO_PROGRESS_WITH_OPEN_ISSUES; ran a real review.
        expect(r.body.status).not.toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("non-empty priorFindings still short-circuits NO_PROGRESS (no regression)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 0,
            lastResultStatus: "ISSUES",
            priorFindings: [
                {
                    file: "a.js",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "boom",
                },
            ],
            lastBaseline: {
                headSha: "abc1234",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
        })
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: payloadSamePH,
                runAndParse: runSpy,
            }),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(r.body.blockingFindings).toHaveLength(1)
        expect(runSpy).not.toHaveBeenCalled()
    })
})

// v0.1.31 — the MAX_BLOCKS pre-cap must not slam shut the empty-cache
// recovery hatch. A context that already hit the cap on the broken
// empty-cache loop (the exact mobile:tmi-chat-fixes-and-such failure
// mode) must still self-heal: lastResultStatus=ISSUES + empty
// priorFindings → fall through to a real review even when
// blockCount >= maxBlocks.
describe("handleReview — MAX_BLOCKS recovery exemption for empty-cache (v0.1.31)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const samePH = () =>
        makePayload({
            files: {
                modified: [{ path: "a.js" }],
                untracked: [],
                deleted: [],
                renamed: [],
                priorFindingContext: [],
            },
            progressHash: "p",
        })

    test("blockCount AT cap + lastResultStatus=ISSUES + empty priorFindings → real review (not MAX_BLOCKS)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 2, // minimalConfig().limits.maxBlocks
            lastResultStatus: "ISSUES",
            priorFindings: [],
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
        })
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" },
        }))
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: samePH, runAndParse: runSpy }),
        })
        // The pre-cap MUST NOT fire — fall through to a real review.
        expect(r.body.code).not.toBe("MAX_BLOCKS")
        expect(r.body.status).not.toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("blockCount AT cap + lastResultStatus=ISSUES with REAL priorFindings still escalates MAX_BLOCKS (no regression)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 2,
            lastResultStatus: "ISSUES",
            priorFindings: [
                {
                    file: "a.js",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "boom",
                },
            ],
            lastBaseline: {
                headSha: "abc",
                progressHash: "p",
                ...cacheKeysFor(minimalConfig()),
                files: {
                    modified: [{ path: "a.js" }],
                    untracked: [],
                    deleted: [],
                    renamed: [],
                    priorFindingContext: [],
                },
                totalBytes: 0,
                truncated: false,
            },
        })
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: samePH, runAndParse: runSpy }),
        })
        expect(r.body.code).toBe("MAX_BLOCKS")
        expect(runSpy).not.toHaveBeenCalled()
    })

    test("blockCount AT cap + lastResultStatus=GOOD_TO_GO still escalates MAX_BLOCKS (recovery is ISSUES-specific)", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            blockCount: 2,
            lastResultStatus: "GOOD_TO_GO",
            priorFindings: [],
        })
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: samePH, runAndParse: runSpy }),
        })
        expect(r.body.code).toBe("MAX_BLOCKS")
        expect(runSpy).not.toHaveBeenCalled()
    })
})

describe("handleReview — exclusions wiring (v1.1)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("the payload's omitted files and diff ref are threaded into the prompt", async () => {
        let received = null
        const runAndParse = jest.fn(async ({ prompt }) => {
            received = prompt
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        omittedFiles: [{ path: "a.js", reason: "maxFiles" }],
                        diffRef: "HEAD",
                    }),
                runAndParse,
            }),
        })
        expect(received).toContain("<<<OMITTED_FILES>>>")
        expect(received).toContain('"path": "a.js"')
        expect(received).toContain("diff HEAD -- <path>")
    })

    test("state.exclusions is threaded into wrapPrompt", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "a.js",
                    message: "noise",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        let received = null
        const runAndParse = jest.fn(async ({ prompt }) => {
            received = prompt
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        expect(received).toContain("<<<EXCLUSIONS>>>")
        expect(received).toContain('"file": "a.js"')
        expect(received).toContain('"message": "noise"')
    })

    test("expired exclusions are removed at review start and the cache is invalidated", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                { file: "old.js", message: "expired", excludedAt: 1 },
                {
                    file: "a.js",
                    message: "noise",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const saveSpy = jest.spyOn(store, "save")
        let received = null
        const runAndParse = jest.fn(async ({ prompt }) => {
            received = prompt
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: () => makePayload(), runAndParse }),
        })
        expect(saveSpy.mock.calls[0][1]).toEqual({
            exclusions: [expect.objectContaining({ file: "a.js" })],
            dirtySinceLastReview: true,
            lastBaseline: null,
        })
        expect(received).toContain('"message": "noise"')
        expect(received).not.toContain("expired")
        expect(store.peek("/repo|main").exclusions.map((e) => e.file)).toEqual([
            "a.js",
        ])
    })

    test("ISSUES result drops excluded findings from saved priorFindings", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "a.js",
                    message: "noise",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }, { path: "b.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "noise",
                        },
                        {
                            file: "b.js",
                            line: 2,
                            severity: "blocker",
                            category: "bug",
                            message: "real",
                        },
                    ],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        // Excluded finding stripped; real one survives.
        expect(after.priorFindings).toHaveLength(1)
        expect(after.priorFindings[0].file).toBe("b.js")
    })
})

describe("handleReview — excluded findings dropped from RESPONSE too (v1.1.1)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("reviewer re-emits an excluded blocker: server drops it; status stays GOOD_TO_GO", async () => {
        // Server-side guarantee: even if the reviewer ignores the
        // EXCLUSIONS prompt directive and re-emits a suppressed
        // (file, message), the orchestrator drops it before computing
        // blocking + status. The user-facing response stays clean.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "a.js",
                    message: "noise",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    // Reviewer ignores the directive and re-emits the
                    // excluded finding (and ONLY that finding).
                    status: "ISSUES",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "noise",
                        },
                    ],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        // No blockers reach the response; status flips to GOOD_TO_GO.
        expect(r.body.blockingFindings).toEqual([])
        expect(r.body.findings).toEqual([])
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("reviewer emits an excluded blocker AND a different real blocker: response carries only the real one", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "a.js",
                    message: "noise",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }, { path: "b.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "noise",
                        },
                        {
                            file: "b.js",
                            line: 2,
                            severity: "blocker",
                            category: "bug",
                            message: "real",
                        },
                    ],
                    raw: {
                        exitCode: 0,
                        durationMs: 1,
                        rawStdout: "{}",
                        rawStderr: "",
                    },
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.findings).toHaveLength(1)
        expect(r.body.findings[0].file).toBe("b.js")
        expect(r.body.blockingFindings).toHaveLength(1)
    })
})

describe("handleReview — concurrent exclusion mutation isn't clobbered (v1.1.2)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("an exclusion added DURING the review survives the final save", async () => {
        // Mid-flight mutation: handleReview captures state at the
        // start (empty exclusions). The runAndParse stub then mutates
        // the store directly — simulating a /dashboard/exclusions POST
        // landing while the reviewer is still running. When the review
        // pipeline completes and writes nextState back, the helper
        // re-reads peek() and forces the latest exclusions into the
        // write so the user's mutation isn't lost.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
        })
        const runAndParse = async () => {
            // Concurrent dashboard add — exactly what handleExclusionMutation does:
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [
                    {
                        file: "z.js",
                        message: "added mid-run",
                        excludedAt: 42,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                    },
                ],
            })
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        // The mid-run add survived the final save.
        expect(after.exclusions).toEqual([
            {
                file: "z.js",
                message: "added mid-run",
                excludedAt: 42,
                expiresAt: Number.MAX_SAFE_INTEGER,
            },
        ])
    })

    test("an exclusion REMOVED during the review stays removed (no zombie resurrection)", async () => {
        // Seed with one exclusion. Mid-review the user removes it.
        // The review save must NOT bring it back.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "old.js",
                    message: "obsolete",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const runAndParse = async () => {
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [], // user removed it via /dashboard/exclusions
            })
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        // The mid-run removal survived; review didn't write the
        // stale exclusion back.
        expect(after.exclusions).toEqual([])
    })

    test("priorFindings being saved is re-filtered against the latest exclusions", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
        })
        const runAndParse = async () => {
            // User adds an exclusion for "a.js / noise" mid-run.
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [
                    {
                        file: "a.js",
                        message: "noise",
                        excludedAt: 7,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                    },
                ],
            })
            // Reviewer returns both the excluded one and a real one.
            return {
                status: "ISSUES",
                findings: [
                    {
                        file: "a.js",
                        line: 1,
                        severity: "blocker",
                        category: "bug",
                        message: "noise",
                    },
                    {
                        file: "b.js",
                        line: 2,
                        severity: "blocker",
                        category: "bug",
                        message: "real",
                    },
                ],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }, { path: "b.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        // The newly-added exclusion survived AND priorFindings was
        // re-filtered against it — only the real finding remains.
        expect(after.exclusions).toEqual([
            {
                file: "a.js",
                message: "noise",
                excludedAt: 7,
                expiresAt: Number.MAX_SAFE_INTEGER,
            },
        ])
        expect(after.priorFindings).toHaveLength(1)
        expect(after.priorFindings[0].file).toBe("b.js")
    })
})

describe("handleReview — mid-run exclusion drift invalidates cache (v1.1.6)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("mid-run ADD forces dirtySinceLastReview=true and lastBaseline=null", async () => {
        // Seed a fresh context (no exclusions). The runAndParse stub
        // simulates a /dashboard/exclusions add landing while the
        // reviewer is running — the verdict the reviewer reaches was
        // computed against the OLD (empty) exclusion list, so the
        // baseline must NOT be cached.
        store.save("/repo|main", { repoRoot: "/repo", branch: "main" })
        const runAndParse = async () => {
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [
                    {
                        file: "z.js",
                        message: "added mid-run",
                        excludedAt: 42,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                    },
                ],
            })
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.lastBaseline).toBeNull()
        expect(after.dirtySinceLastReview).toBe(true)
    })

    test("mid-run REMOVE forces dirtySinceLastReview=true and lastBaseline=null", async () => {
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "old.js",
                    message: "obsolete",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const runAndParse = async () => {
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [],
            })
            return {
                status: "GOOD_TO_GO",
                findings: [],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.lastBaseline).toBeNull()
        expect(after.dirtySinceLastReview).toBe(true)
    })

    test("no exclusion drift leaves cache fields written normally", async () => {
        // No mutation during the run — the terminal save should NOT
        // force lastBaseline=null. A normal GOOD_TO_GO writes a fresh
        // baseline and clears dirtySinceLastReview.
        store.save("/repo|main", { repoRoot: "/repo", branch: "main" })
        const runAndParse = async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw: {
                exitCode: 0,
                durationMs: 1,
                rawStdout: "{}",
                rawStderr: "",
            },
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.lastBaseline).not.toBeNull()
        expect(after.dirtySinceLastReview).toBe(false)
    })
})

describe("handleReview — response uses LIVE exclusions, not stale snapshot (v1.1.3)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("exclusion added DURING the review is honored in the HTTP response too", async () => {
        // The review pipeline captures state at its start. If we
        // computed kept/blocking/status from that stale snapshot, the
        // dashboard's mid-run /dashboard/exclusions add would have
        // landed in the persisted state (thanks to saveContext) but
        // the user-facing response and the archive entry would still
        // surface the suppressed finding. Codex flagged this. The fix
        // re-reads exclusions via store.peek BEFORE filtering kept.
        store.save("/repo|main", { repoRoot: "/repo", branch: "main" })
        const runAndParse = async () => {
            // Mid-run: simulate a /dashboard/exclusions POST adding an
            // exclusion for the (a.js, "mid-run noise") pair the
            // reviewer is about to emit.
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [
                    {
                        file: "a.js",
                        message: "mid-run noise",
                        excludedAt: 42,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                    },
                ],
            })
            return {
                status: "ISSUES",
                findings: [
                    {
                        file: "a.js",
                        line: 1,
                        severity: "blocker",
                        category: "bug",
                        message: "mid-run noise",
                    },
                ],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        // The freshly-excluded finding is filtered out of the response.
        expect(r.body.findings).toEqual([])
        expect(r.body.blockingFindings).toEqual([])
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("exclusion REMOVED during the review lets a previously-suppressed finding surface", async () => {
        // Inverse race: state.exclusions captured = [{noise}]. Mid-run
        // the user CLEARS the exclusions. The reviewer emits the
        // (now-un-excluded) finding. The response must surface it.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            exclusions: [
                {
                    file: "a.js",
                    message: "was-excluded",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const runAndParse = async () => {
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [], // user un-excluded mid-run
            })
            return {
                status: "ISSUES",
                findings: [
                    {
                        file: "a.js",
                        line: 1,
                        severity: "blocker",
                        category: "bug",
                        message: "was-excluded",
                    },
                ],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        // The previously-excluded finding now surfaces because the user
        // cleared their exclusion mid-run.
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.findings).toHaveLength(1)
        expect(r.body.findings[0].file).toBe("a.js")
        expect(r.body.blockingFindings).toHaveLength(1)
    })
})

describe("handleReview — remove-mid-run preserves priorFindings cache (v1.1.4)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    test("response reports ISSUES AND priorFindings carries the unblocked blocker", async () => {
        // Codex caught: response was correct (live filter) but the
        // priorFindings cache was being re-filtered with the STALE
        // state.exclusions snapshot, leaving the cache empty while
        // lastResultStatus="ISSUES". On the next Stop event,
        // NO_PROGRESS would fire with an empty findings list — the
        // exact stuck-loop shape v0.1.30 was built to prevent.
        store.save("/repo|main", {
            repoRoot: "/repo",
            branch: "main",
            // SNAPSHOT-time: the exclusion exists.
            exclusions: [
                {
                    file: "a.js",
                    message: "was-excluded",
                    excludedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                },
            ],
        })
        const runAndParse = async () => {
            // Mid-run: the user clears the exclusion via the dashboard.
            store.save("/repo|main", {
                ...store.get({
                    key: "/repo|main",
                    repoRoot: "/repo",
                    branch: "main",
                }),
                exclusions: [],
            })
            return {
                status: "ISSUES",
                findings: [
                    {
                        file: "a.js",
                        line: 1,
                        severity: "blocker",
                        category: "bug",
                        message: "was-excluded",
                    },
                ],
                raw: {
                    exitCode: 0,
                    durationMs: 1,
                    rawStdout: "{}",
                    rawStderr: "",
                },
            }
        }
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({
                        files: {
                            modified: [{ path: "a.js" }],
                            untracked: [],
                            deleted: [],
                            renamed: [],
                            priorFindingContext: [],
                        },
                    }),
                runAndParse,
            }),
        })
        // Response uses live exclusions → ISSUES + 1 blocker (v1.1.3
        // already covered this).
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.blockingFindings).toHaveLength(1)
        // Persisted cache also carries the blocker — without v1.1.4
        // the stale filter would have wiped it.
        const after = store.get({
            key: "/repo|main",
            repoRoot: "/repo",
            branch: "main",
        })
        expect(after.lastResultStatus).toBe("ISSUES")
        expect(after.priorFindings).toHaveLength(1)
        expect(after.priorFindings[0].file).toBe("a.js")
        // Defense-in-depth: the next Stop event won't trigger an
        // empty-cache NO_PROGRESS_WITH_OPEN_ISSUES loop because the
        // cache has the blocker the response showed.
    })
})

describe("handleReview — baseline after a passing review clears prior findings", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const priorFinding = {
        file: "a.js",
        line: 1,
        severity: "major",
        category: "bug",
        message: "fixed since",
    }
    const raw = { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" }
    // Like the real buildPayload, the hash depends on the prior set.
    const payloadForPriors = ({ priorFindings }) =>
        priorFindings.length > 0
            ? makePayload({
                  progressHash: "with-priors",
                  priorFindingPaths: ["a.js"],
              })
            : makePayload({ progressHash: "prior-free" })
    const seedIssues = () =>
        store.save(happyContext.key, {
            ...happyContext,
            lastResultStatus: "ISSUES",
            priorFindings: [priorFinding],
            lastBaseline: seededBaseline("old"),
            dirtySinceLastReview: true,
        })
    const savedBaseline = () => store.get(happyContext).lastBaseline

    test("a forced GOOD_TO_GO over open priors lets the next Stop hook short-circuit NO_CHANGES", async () => {
        seedIssues()
        const build = jest.fn(payloadForPriors)
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw,
        }))
        const deps = makeDeps({
            buildPayload: build,
            runAndParse: runSpy,
            currentHeadSha: () => "abc1234",
            // Reviewed edits are still uncommitted.
            isWorkingTreeClean: () => false,
        })
        const forced = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(forced.body.status).toBe("GOOD_TO_GO")
        expect(savedBaseline().progressHash).toBe("prior-free")
        expect(build).toHaveBeenCalledTimes(2)
        expect(build.mock.calls[1][0].priorFindings).toEqual([])

        const stop = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(stop.body.status).toBe("NO_CHANGES")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("a git timeout in the prior-free build fails the request before the reviewer runs", async () => {
        seedIssues()
        const before = store.get(happyContext)
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", force: true },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: async (args) => {
                    if (args.priorFindings.length === 0) {
                        throw Object.assign(new Error("git timed out"), {
                            code: "GIT_TIMEOUT",
                        })
                    }
                    return payloadForPriors(args)
                },
                runAndParse: runSpy,
            }),
        })
        expect(r.httpStatus).toBe(503)
        expect(r.body.code).toBe("GIT_TIMEOUT")
        expect(runSpy).not.toHaveBeenCalled()
        expect(store.get(happyContext)).toEqual(before)
    })

    test("an ISSUES result keeps the reviewed baseline, still fast-path eligible", async () => {
        seedIssues()
        const build = jest.fn(payloadForPriors)
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: build,
                runAndParse: async () => ({
                    status: "ISSUES",
                    findings: [priorFinding],
                    raw,
                }),
            }),
        })
        expect(r.body.status).toBe("ISSUES")
        expect(savedBaseline().progressHash).toBe("with-priors")
        expect(savedBaseline().fastPathEligible).toBeUndefined()
    })

    test("a cached NO_PROGRESS_WITH_OPEN_ISSUES skips the prior-free build", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            lastResultStatus: "ISSUES",
            priorFindings: [priorFinding],
            lastBaseline: seededBaseline("with-priors"),
            dirtySinceLastReview: true,
        })
        const build = jest.fn(payloadForPriors)
        const runSpy = jest.fn()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build, runAndParse: runSpy }),
        })
        expect(r.body.status).toBe("NO_PROGRESS_WITH_OPEN_ISSUES")
        expect(build).toHaveBeenCalledTimes(1)
        expect(runSpy).not.toHaveBeenCalled()
    })

    test("builds the prior-free payload before the reviewer runs", async () => {
        seedIssues()
        const order = []
        const build = jest.fn((args) => {
            order.push(
                args.priorFindings.length > 0 ? "reviewed" : "prior-free"
            )
            return payloadForPriors(args)
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({
                buildPayload: build,
                runAndParse: async () => {
                    order.push("reviewer")
                    return { status: "GOOD_TO_GO", findings: [], raw }
                },
            }),
        })
        expect(order).toEqual(["reviewed", "prior-free", "reviewer"])
        expect(savedBaseline().fastPathEligible).toBeUndefined()
    })

    test("a rejected prior-free baseline can't be served by the clean-tree fast path", async () => {
        // fallbackToHead with a clean tree at the same HEAD and base would
        // otherwise return NO_CHANGES from the with-priors baseline and
        // never review the file that dropping the priors exposed.
        const cfg = minimalConfig()
        cfg.payload = { ...(cfg.payload ?? {}), fallbackToHead: true }
        store.save(happyContext.key, {
            ...happyContext,
            lastResultStatus: "ISSUES",
            priorFindings: [priorFinding],
            lastBaseline: seededBaseline("old", cfg),
            dirtySinceLastReview: true,
        })
        const range = { source: "head-fallback", baseSha: "base1" }
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      ...range,
                      progressHash: "with-priors",
                      priorFindingPaths: ["ignored.lock"],
                      blockHashes: ["block-ignored.lock"],
                  })
                : makePayload({
                      ...range,
                      progressHash: "prior-free",
                      blockHashes: ["block-a.js"],
                  })
        )
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw,
        }))
        const deps = makeDeps({
            buildPayload: build,
            runAndParse: runSpy,
            currentHeadSha: () => "abc1234",
            isWorkingTreeClean: () => true,
            resolveFallbackBase: () => "base1",
        })
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: cfg,
            store,
            deps,
        })
        expect(savedBaseline()).toMatchObject({
            progressHash: "with-priors",
            fastPathEligible: false,
        })

        const stop = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            deps,
        })
        expect(stop.body.status).toBe("GOOD_TO_GO")
        expect(runSpy).toHaveBeenCalledTimes(2)
        // The fresh review was prior-free, so its baseline is eligible again.
        expect(savedBaseline().fastPathEligible).toBeUndefined()
    })

    test("a GOOD_TO_GO with no priors fed in does not rebuild", async () => {
        const build = jest.fn(payloadForPriors)
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(build).toHaveBeenCalledTimes(1)
        expect(savedBaseline().progressHash).toBe("prior-free")
    })

    test("keeps the reviewed baseline when the prior-free build shows a block the reviewer never saw", async () => {
        // Dropping an ignored flagged file freed payload budget, so the
        // prior-free prompt now carries a file the reviewed one omitted.
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["ignored.lock"],
                      blockHashes: ["block-ignored.lock", "block-a.js"],
                  })
                : makePayload({
                      progressHash: "prior-free",
                      blockHashes: ["block-a.js", "block-b.js"],
                  })
        )
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(build).toHaveBeenCalledTimes(2)
        expect(savedBaseline().progressHash).toBe("with-priors")
    })

    test("caches the prior-free baseline when it only turns a fully reviewed file into an omission marker, so the next Stop hook is NO_CHANGES", async () => {
        // maxFiles reached: the prior file didn't count against it in the
        // reviewed build, so b.js got its full diff; in the prior-free
        // build a.js counts again and b.js is only a marker.
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["a.js"],
                      blockHashes: ["block-a.js", "block-b.js"],
                      markerBlockHashes: [],
                      contentHashes: ["content-a.js", "content-b.js"],
                  })
                : makePayload({
                      progressHash: "prior-free",
                      blockHashes: ["block-a.js", "marker-b.js"],
                      markerBlockHashes: ["marker-b.js"],
                      contentHashes: ["content-a.js", "content-b.js"],
                  })
        )
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw,
        }))
        const deps = makeDeps({
            buildPayload: build,
            runAndParse: runSpy,
            currentHeadSha: () => "abc1234",
            isWorkingTreeClean: () => false,
        })
        const agent = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(agent.body.status).toBe("GOOD_TO_GO")
        expect(savedBaseline().progressHash).toBe("prior-free")
        expect(savedBaseline().fastPathEligible).toBeUndefined()
        const stop = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(stop.body.status).toBe("NO_CHANGES")
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("a marker doesn't excuse a full block or a fingerprint the reviewer never saw", async () => {
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["a.js"],
                      blockHashes: ["block-a.js", "marker-b.js"],
                      markerBlockHashes: ["marker-b.js"],
                      contentHashes: ["content-a.js", "content-b.js"],
                  })
                : makePayload({
                      progressHash: "prior-free",
                      // b.js now shown in full: never reviewed.
                      blockHashes: ["block-a.js", "block-b.js", "marker-c.js"],
                      markerBlockHashes: ["marker-c.js"],
                      contentHashes: ["content-a.js", "content-b.js"],
                  })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(savedBaseline()).toMatchObject({
            progressHash: "with-priors",
            fastPathEligible: false,
        })
    })

    test("keeps the reviewed baseline when the prior-free build has a fingerprint the reviewer never saw", async () => {
        // A file changed between the two builds beyond what the prompt
        // shows: same blocks, different content fingerprint.
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["a.js"],
                  })
                : makePayload({
                      progressHash: "prior-free",
                      contentHashes: ["content-a.js-edited"],
                  })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(savedBaseline()).toMatchObject({
            progressHash: "with-priors",
            fastPathEligible: false,
        })
    })

    test("keeps the reviewed baseline when HEAD moved between the two builds", async () => {
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["a.js"],
                  })
                : makePayload({ progressHash: "prior-free", headSha: "moved" })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(savedBaseline().progressHash).toBe("with-priors")
    })

    test("keeps the reviewed baseline when block lists are missing", async () => {
        seedIssues()
        const build = jest.fn(({ priorFindings }) =>
            priorFindings.length > 0
                ? makePayload({
                      progressHash: "with-priors",
                      priorFindingPaths: ["a.js"],
                  })
                : makePayload({
                      progressHash: "prior-free",
                      blockHashes: undefined,
                  })
        )
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(savedBaseline().progressHash).toBe("with-priors")
    })

    test("a failed re-baseline keeps the reviewed baseline and still reports GOOD_TO_GO", async () => {
        seedIssues()
        const build = jest
            .fn(payloadForPriors)
            .mockImplementationOnce(payloadForPriors)
            .mockImplementationOnce(() => {
                throw new Error("git vanished")
            })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ buildPayload: build }),
        })
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(savedBaseline().progressHash).toBe("with-priors")
    })
})

describe("handleReview — cache hits require the same commit range", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const raw = { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" }
    const fallbackConfig = () => {
        const cfg = minimalConfig()
        cfg.payload = { ...(cfg.payload ?? {}), fallbackToHead: true }
        return cfg
    }
    const seed = (cfg, baseline) =>
        store.save(happyContext.key, {
            ...happyContext,
            lastResultStatus: "GOOD_TO_GO",
            // Dirty, so the fast path stays out of it: this is the
            // post-build cache check.
            dirtySinceLastReview: true,
            lastBaseline: { ...seededBaseline("same", cfg), ...baseline },
        })
    const review = (cfg, payload) => {
        const runSpy = jest.fn(async () => ({
            status: "GOOD_TO_GO",
            findings: [],
            raw,
        }))
        return handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: cfg,
            store,
            deps: makeDeps({
                buildPayload: () =>
                    makePayload({ progressHash: "same", ...payload }),
                runAndParse: runSpy,
            }),
        }).then((r) => ({ r, runSpy }))
    }

    test("reviews when the fallback merge-base moved under an identical progressHash", async () => {
        const cfg = fallbackConfig()
        seed(cfg, { source: "head-fallback", baseSha: "base1" })
        const { r, runSpy } = await review(cfg, {
            source: "head-fallback",
            baseSha: "base2",
        })
        expect(runSpy).toHaveBeenCalledTimes(1)
        expect(r.body.status).toBe("GOOD_TO_GO")
    })

    test("still hits NO_CHANGES for the same fallback range", async () => {
        const cfg = fallbackConfig()
        seed(cfg, { source: "head-fallback", baseSha: "base1" })
        const { r, runSpy } = await review(cfg, {
            source: "head-fallback",
            baseSha: "base1",
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(runSpy).not.toHaveBeenCalled()
    })

    test("reviews when HEAD differs under an identical progressHash", async () => {
        seed(minimalConfig(), {})
        const { runSpy } = await review(minimalConfig(), { headSha: "other" })
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("reviews when the payload's fingerprint is incomplete, even with a matching hash", async () => {
        seed(minimalConfig(), {})
        const { runSpy } = await review(minimalConfig(), {
            fingerprintComplete: false,
        })
        expect(runSpy).toHaveBeenCalledTimes(1)
    })

    test("treats a baseline without source as working-tree", async () => {
        seed(minimalConfig(), { source: null })
        const { r, runSpy } = await review(minimalConfig(), {
            source: "working-tree",
        })
        expect(r.body.status).toBe("NO_CHANGES")
        expect(runSpy).not.toHaveBeenCalled()
    })
})

describe("handleReview — attempts since the last pass", () => {
    let store
    let archive
    beforeEach(() => {
        store = makeStoreInMemory()
        archive = { write: jest.fn() }
    })
    afterEach(() => cleanupStore(store))

    const raw = { exitCode: 0, durationMs: 1, rawStdout: "{}", rawStderr: "" }
    const finding = {
        file: "a.js",
        line: 1,
        severity: "major",
        category: "bug",
        message: "still broken",
    }
    let n = 0
    const reviewWith = (status) =>
        handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                // A fresh progressHash per call so no cache short-circuit.
                buildPayload: () => makePayload({ progressHash: `p${++n}` }),
                runAndParse: async () => ({
                    status,
                    findings: status === "ISSUES" ? [finding] : [],
                    raw,
                }),
            }),
        })
    const lastArchived = () => archive.write.mock.calls.at(-1)[0]
    const state = () => store.get(happyContext)

    test("counts every review until a pass, across an idle reset of the round", async () => {
        await reviewWith("ISSUES")
        await reviewWith("ISSUES")
        expect(state().attemptsSincePass).toBe(2)
        // What the idle reset does: loop counters go, the attempt count stays.
        store.save(happyContext.key, { ...state(), codexRounds: 0 })
        await reviewWith("GOOD_TO_GO")
        expect(lastArchived()).toMatchObject({ round: 1, attempt: 3 })
        expect(state().attemptsSincePass).toBe(0)
        await reviewWith("GOOD_TO_GO")
        expect(lastArchived().attempt).toBe(1)
    })

    test("a pass with notes also clears the count", async () => {
        await reviewWith("ISSUES")
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                buildPayload: () => makePayload({ progressHash: "notes" }),
                runAndParse: async () => ({
                    status: "GOOD_TO_GO",
                    findings: [{ ...finding, severity: "minor" }],
                    raw,
                }),
            }),
        })
        expect(lastArchived().attempt).toBe(2)
        expect(state().attemptsSincePass).toBe(0)
    })

    test("a reviewer failure counts as an attempt", async () => {
        await handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            archive,
            deps: makeDeps({
                runAndParse: async () => ({
                    status: "ESCALATE",
                    reason: "reviewer crashed",
                    findings: [],
                    raw,
                }),
            }),
        })
        expect(lastArchived().attempt).toBe(1)
        expect(state().attemptsSincePass).toBe(1)
    })

    test("a context saved before the counter existed continues from its round", async () => {
        // Only a state file written by an older build lacks the field;
        // contexts the store creates start from blankContext.
        writeFileSync(
            path.join(store.__dir, "state.json"),
            JSON.stringify({
                version: 1,
                contexts: {
                    [happyContext.key]: {
                        ...happyContext,
                        codexRounds: 2,
                        blockCount: 0,
                        lastReviewedAt: 0,
                        lastResultStatus: "ISSUES",
                    },
                },
            })
        )
        // Reopen the same temp dir so cleanupStore still removes it.
        const dir = store.__dir
        store = createStateStore({
            filePath: path.join(dir, "state.json"),
            now: () => 0,
        })
        store.__dir = dir
        await reviewWith("GOOD_TO_GO")
        expect(lastArchived().attempt).toBe(3)
    })
})

describe("handleReview — review key and caller extras (hot-reload plan §5.5)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const raw = { durationMs: 1, exitCode: 0, timedOut: false }
    const pass = async () => ({ status: "GOOD_TO_GO", findings: [], raw })
    const blocking = {
        file: "a.js",
        line: 1,
        severity: "major",
        category: "bug",
        message: "m",
    }
    const fail = async () => ({ status: "ISSUES", findings: [blocking], raw })
    const run = (
        runAndParse,
        { config = minimalConfig(), body = {}, ...rest } = {}
    ) =>
        handleReview({
            body: { cwd: "/repo", trigger: "mcp_tool", ...body },
            config,
            store,
            deps: makeDeps({ runAndParse }),
            ...rest,
        })

    test("a reasoning-effort change (outside reviewConfigHash) runs a fresh review", async () => {
        const spy = jest.fn(pass)
        await run(spy)
        const cfg = minimalConfig()
        cfg.codex = { ...cfg.codex, reasoningEffort: "xhigh" }
        expect(computeReviewConfigHash(cfg)).toBe(
            computeReviewConfigHash(minimalConfig())
        )
        expect((await run(spy, { config: cfg })).body.status).toBe("GOOD_TO_GO")
        expect((await run(spy, { config: cfg })).body.status).toBe("NO_CHANGES")
        expect(spy).toHaveBeenCalledTimes(2)
    })

    test.each(["reviewVersion", "shellVersion"])(
        "a different %s reviews the unchanged tree again; the same one short-circuits",
        async (field) => {
            const spy = jest.fn(pass)
            await run(spy, { [field]: "a" })
            expect((await run(spy, { [field]: "a" })).body.status).toBe(
                "NO_CHANGES"
            )
            expect((await run(spy, { [field]: "b" })).body.status).toBe(
                "GOOD_TO_GO"
            )
            expect(spy).toHaveBeenCalledTimes(2)
        }
    )

    test("different provider overrides don't share a baseline", async () => {
        const spy = jest.fn(pass)
        await run(spy, { body: { provider: "codex" } })
        await run(spy, { body: { provider: "claude" } })
        await run(spy, { body: { provider: "codex" } })
        expect(spy).toHaveBeenCalledTimes(3)
    })

    describe("review rules", () => {
        const fileConfig = () => {
            const cfg = minimalConfig()
            cfg.reviewer = { provider: "codex", rulesFile: "/r/rules.md" }
            return cfg
        }

        test("the prompt carries the resolved rules before the diff", async () => {
            const spy = jest.fn(pass)
            const rules = createReviewRules(Buffer.from("# Bundled rules"))
            await run(spy, { rules })
            const { prompt } = spy.mock.calls[0][0]
            expect(prompt).toContain("<<<REVIEW_RULES>>>")
            expect(prompt).toContain("# Bundled rules")
            expect(prompt.indexOf("# Bundled rules")).toBeLessThan(
                prompt.indexOf("\n<<<REVIEW_INPUT>>>\n")
            )
        })

        test("without rules the prompt has no rules block", async () => {
            const spy = jest.fn(pass)
            await run(spy)
            expect(spy.mock.calls[0][0].prompt).not.toContain(
                "<<<END_REVIEW_RULES>>>"
            )
        })

        test("an edited rulesFile reviews the unchanged tree again", async () => {
            let text = "# v1"
            const rules = createReviewRules(Buffer.from("b"), {
                readFile: () => Buffer.from(text),
            })
            const spy = jest.fn(pass)
            const config = fileConfig()
            await run(spy, { rules, config })
            expect((await run(spy, { rules, config })).body.status).toBe(
                "NO_CHANGES"
            )
            text = "# v2"
            expect((await run(spy, { rules, config })).body.status).toBe(
                "GOOD_TO_GO"
            )
            expect(spy).toHaveBeenCalledTimes(2)
            expect(spy.mock.calls[1][0].prompt).toContain("# v2")
        })

        test("an unreadable rulesFile escalates without running the reviewer", async () => {
            const rules = createReviewRules(Buffer.from("b"), {
                readFile: () => {
                    throw new RulesError("can't open review rules /r/rules.md")
                },
            })
            const spy = jest.fn(pass)
            const r = await run(spy, { rules, config: fileConfig() })
            expect(r.httpStatus).toBe(500)
            expect(r.body.status).toBe("ESCALATE")
            expect(r.body.code).toBe("REVIEW_RULES_UNREADABLE")
            expect(r.body.reason).toContain("/r/rules.md")
            expect(spy).not.toHaveBeenCalled()
        })

        test("a non-RulesError keeps a generic code", async () => {
            const rules = {
                resolve: () => {
                    throw new Error("boom")
                },
            }
            const r = await run(jest.fn(pass), { rules })
            expect(r.body.code).toBe("REVIEW_RULES_UNREADABLE")
            expect(r.body.reason).toBe("boom")
        })

        test("computeReviewKey covers the rules hash", () => {
            const base = { config: minimalConfig(), provider: "codex" }
            expect(computeReviewKey({ ...base, rulesHash: "a" })).not.toBe(
                computeReviewKey({ ...base, rulesHash: "b" })
            )
            expect(computeReviewKey({ ...base, rulesHash: null })).toBe(
                computeReviewKey(base)
            )
        })
    })

    test("a baseline from before the review key never matches", async () => {
        store.save(happyContext.key, {
            ...happyContext,
            lastResultStatus: "GOOD_TO_GO",
            lastBaseline: {
                headSha: "abc1234",
                progressHash: "g-hash-1",
                reviewConfigHash: computeReviewConfigHash(minimalConfig()),
            },
        })
        const spy = jest.fn(pass)
        expect((await run(spy)).body.status).toBe("GOOD_TO_GO")
        expect(spy).toHaveBeenCalledTimes(1)
        expect(store.get(happyContext).lastBaseline.reviewKey).toBe(
            computeReviewKey({ config: minimalConfig(), provider: "codex" })
        )
    })

    test("caller extras: the same extras short-circuit, other extras review", async () => {
        const spy = jest.fn(pass)
        await run(spy, { body: { extra_instructions: "focus on auth" } })
        expect(
            (await run(spy, { body: { extra_instructions: "focus on auth" } }))
                .body.status
        ).toBe("NO_CHANGES")
        expect(
            (await run(spy, { body: { extra_instructions: "perf only" } })).body
                .status
        ).toBe("GOOD_TO_GO")
        expect(spy).toHaveBeenCalledTimes(2)
        expect(computeExtrasHash("")).toBeNull()
        expect(computeExtrasHash(undefined)).toBeNull()
    })

    test("a Stop hook after an MCP pass with extras gets NO_CHANGES; after ISSUES it reviews", async () => {
        const spy = jest.fn(pass)
        await run(spy, { body: { extra_instructions: "focus" } })
        expect(
            (await run(spy, { body: { trigger: "stop_hook" } })).body.status
        ).toBe("NO_CHANGES")
        expect(spy).toHaveBeenCalledTimes(1)

        store.reset(happyContext)
        const failing = jest.fn(fail)
        await run(failing, { body: { extra_instructions: "focus" } })
        const passing = jest.fn(pass)
        expect(
            (await run(passing, { body: { trigger: "stop_hook" } })).body.status
        ).toBe("GOOD_TO_GO")
        expect(passing).toHaveBeenCalledTimes(1)
    })

    const slow = () => {
        const gates = []
        const spy = jest.fn(
            (args) =>
                new Promise((resolve) => {
                    gates.push(() =>
                        resolve({
                            status: "GOOD_TO_GO",
                            findings: [],
                            raw: { ...raw, model: args.config.codex.model },
                        })
                    )
                })
        )
        return { spy, gates }
    }
    const tick = () => new Promise((r) => setImmediate(r))

    test("calls with different extras don't join a running review; identical ones do", async () => {
        const { spy, gates } = slow()
        const deps = makeDeps({ runAndParse: spy, inflight: new Map() })
        const call = (extras) =>
            handleReview({
                body: {
                    cwd: "/repo",
                    trigger: "mcp_tool",
                    extra_instructions: extras,
                },
                config: minimalConfig(),
                store,
                deps,
            })
        const a = call("x")
        await tick()
        const same = call("x")
        const other = call("y")
        await tick()
        expect(spy).toHaveBeenCalledTimes(1)
        gates.shift()()
        const [ra, rs] = await Promise.all([a, same])
        expect(rs).toBe(ra)
        // "y" queued behind "x" on the context chain, then ran its own.
        await tick()
        expect(spy).toHaveBeenCalledTimes(2)
        gates.shift()()
        expect((await other).body.status).toBe("GOOD_TO_GO")
    })

    test("a Stop hook doesn't join a running MCP review with extras; it queues, then gets NO_CHANGES", async () => {
        const { spy, gates } = slow()
        const deps = makeDeps({ runAndParse: spy, inflight: new Map() })
        const mcp = handleReview({
            body: {
                cwd: "/repo",
                trigger: "mcp_tool",
                extra_instructions: "x",
            },
            config: minimalConfig(),
            store,
            deps,
        })
        await tick()
        const hook = handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        await tick()
        gates.shift()()
        expect((await mcp).body.status).toBe("GOOD_TO_GO")
        expect((await hook).body.status).toBe("NO_CHANGES")
        expect(spy).toHaveBeenCalledTimes(1)
    })

    test("a model change mid-review queues instead of joining, and runs with the new model", async () => {
        const { spy, gates } = slow()
        const deps = makeDeps({ runAndParse: spy, inflight: new Map() })
        const call = (model) => {
            const config = minimalConfig()
            config.codex = { ...config.codex, model }
            return handleReview({
                body: { cwd: "/repo", trigger: "mcp_tool" },
                config,
                store,
                deps,
            })
        }
        const first = call("m1")
        await tick()
        const joined = call("m1")
        const changed = call("m2")
        await tick()
        gates.shift()()
        expect(await joined).toBe(await first)
        await tick()
        gates.shift()()
        expect((await changed).body.status).toBe("GOOD_TO_GO")
        expect(spy).toHaveBeenCalledTimes(2)
        expect(spy.mock.calls[1][0].config.codex.model).toBe("m2")
    })

    test("a project-config edit mid-review queues the next request on the new settings", async () => {
        const { spy, gates } = slow()
        let projectConfig = null
        const deps = makeDeps({
            runAndParse: spy,
            inflight: new Map(),
            loadProjectConfig: () => projectConfig,
        })
        const call = () =>
            handleReview({
                body: { cwd: "/repo", trigger: "mcp_tool" },
                config: minimalConfig(),
                store,
                deps,
            })
        const first = call()
        await tick()
        projectConfig = { blockingSeverities: ["blocker"] }
        const second = call()
        await tick()
        gates.shift()()
        await first
        await tick()
        expect(spy).toHaveBeenCalledTimes(2)
        expect(spy.mock.calls[1][0].config.blockingSeverities).toEqual([
            "blocker",
        ])
        gates.shift()()
        await second
    })

    test("the reviewer runs through spawnTool with the config pinned at admission", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "review-spawn-"))
        try {
            const schema = createOutputSchema(
                readFileSync(
                    new URL("./codex-output.schema.json", import.meta.url)
                ),
                { strictPath: path.join(dir, "strict.json") }
            )
            const spawnTool = jest.fn(() => {
                throw new Error("spawn refused in test")
            })
            const pinned = Object.freeze(minimalConfig())
            const r = await handleReview({
                body: { cwd: "/repo", trigger: "mcp_tool" },
                config: pinned,
                store,
                schema,
                deps: makeDeps({ runAndParse: undefined, spawnTool }),
            })
            expect(r.httpStatus).toBe(502)
            expect(spawnTool).toHaveBeenCalledTimes(1)
            const [name, , opts] = spawnTool.mock.calls[0]
            expect(name).toBe("codex")
            expect(opts.config).toBe(pinned)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe("handleReview — request deadlines (hot-reload plan §5.5)", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => cleanupStore(store))

    const gated = () => {
        const gates = []
        const spy = jest.fn(
            () =>
                new Promise((resolve) => {
                    gates.push(() =>
                        resolve({
                            status: "GOOD_TO_GO",
                            findings: [],
                            raw: { durationMs: 1, exitCode: 0 },
                        })
                    )
                })
        )
        return { spy, gates }
    }
    const tick = () => new Promise((r) => setImmediate(r))
    const soon = (ms = 30) => Date.now() + ms

    test("a request queued behind same-context reviews answers at its deadline and never runs", async () => {
        const { spy, gates } = gated()
        let progress = 0
        const deps = makeDeps({
            runAndParse: spy,
            inflight: new Map(),
            contextChains: new Map(),
            buildPayload: () => makePayload({ progressHash: `p${++progress}` }),
        })
        const call = (body, extra = {}) =>
            handleReview({
                body: { cwd: "/repo", trigger: "mcp_tool", ...body },
                config: minimalConfig(),
                store,
                deps,
                ...extra,
            })
        const first = call({ force: true })
        await tick()
        const second = call({ provider: "claude" })
        await tick()
        const hook = await call({ trigger: "stop_hook" }, { deadline: soon() })
        expect(hook.body).toMatchObject({
            status: "ESCALATE",
            code: "DEADLINE_EXCEEDED",
            notifyUser: false,
        })
        expect(hook.background).toBeUndefined()
        expect(deps.inflight.size).toBe(2)
        gates.shift()()
        await first
        await tick()
        gates.shift()()
        await second
        await tick()
        // The abandoned request never ran; the chain went on without it.
        expect(spy).toHaveBeenCalledTimes(2)
        expect(deps.contextChains.size).toBe(0)
    })

    test("a request joined to a slow review stops waiting at its deadline; the review goes on", async () => {
        const { spy, gates } = gated()
        const deps = makeDeps({ runAndParse: spy, inflight: new Map() })
        const call = (extra = {}) =>
            handleReview({
                body: { cwd: "/repo", trigger: "stop_hook" },
                config: minimalConfig(),
                store,
                deps,
                ...extra,
            })
        const owner = call()
        await tick()
        const joined = await call({ deadline: soon() })
        expect(joined.body.code).toBe("DEADLINE_EXCEEDED")
        gates.shift()()
        expect((await owner).body.status).toBe("GOOD_TO_GO")
        expect(store.get(happyContext).lastResultStatus).toBe("GOOD_TO_GO")
    })

    test("a request whose own review outlasts the deadline answers early; the review finishes and is cached", async () => {
        const { spy, gates } = gated()
        const deps = makeDeps({ runAndParse: spy, inflight: new Map() })
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
            deadline: soon(),
        })
        expect(r.body.code).toBe("DEADLINE_EXCEEDED")
        expect(r.background).toBeInstanceOf(Promise)
        // The deadline answer itself is never cached.
        expect(store.get(happyContext).lastResultStatus).toBeNull()
        gates.shift()()
        expect((await r.background).body.status).toBe("GOOD_TO_GO")
        const next = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps,
        })
        expect(next.body.status).toBe("NO_CHANGES")
        expect(spy).toHaveBeenCalledTimes(1)
    })

    test("a deadline already past on arrival still starts the review when nothing is ahead of it", async () => {
        const { spy, gates } = gated()
        const r = await handleReview({
            body: { cwd: "/repo", trigger: "stop_hook" },
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: spy, inflight: new Map() }),
            deadline: Date.now() - 1,
        })
        expect(r.body.code).toBe("DEADLINE_EXCEEDED")
        await tick()
        expect(spy).toHaveBeenCalledTimes(1)
        gates.shift()()
        await r.background
    })

    test("a joiner without a deadline keeps a queued owner from being abandoned", async () => {
        const { spy, gates } = gated()
        let progress = 0
        const deps = makeDeps({
            runAndParse: spy,
            inflight: new Map(),
            buildPayload: () => makePayload({ progressHash: `p${++progress}` }),
        })
        const call = (body, extra = {}) =>
            handleReview({
                body: { cwd: "/repo", trigger: "stop_hook", ...body },
                config: minimalConfig(),
                store,
                deps,
                ...extra,
            })
        const ahead = call({ force: true, trigger: "mcp_tool" })
        await tick()
        const owner = call({}, { deadline: soon(60) })
        await tick()
        const joiner = call({})
        expect((await owner).body.code).toBe("DEADLINE_EXCEEDED")
        gates.shift()()
        await ahead
        await tick()
        gates.shift()()
        expect((await joiner).body.status).toBe("GOOD_TO_GO")
        expect(spy).toHaveBeenCalledTimes(2)
    })

    test("the route handler answers, then waits for the background review before returning", async () => {
        const { spy, gates } = gated()
        const handler = createReviewHandler(() => ({
            config: minimalConfig(),
            store,
            deps: makeDeps({ runAndParse: spy, inflight: new Map() }),
        }))
        const res = {
            status(c) {
                this.statusCode = c
                return this
            },
            json(b) {
                this.body = b
                return this
            },
        }
        let done = false
        const handled = handler(
            { body: { cwd: "/repo", trigger: "stop_hook" } },
            res,
            { config: minimalConfig(), deadline: soon() }
        ).then(() => {
            done = true
        })
        await new Promise((r) => setTimeout(r, 60))
        expect(res.body.code).toBe("DEADLINE_EXCEEDED")
        expect(done).toBe(false)
        gates.shift()()
        await handled
        expect(done).toBe(true)
    })

    test("the deadline also covers context resolution: a slow git answers on time", async () => {
        // Git stalls until finishResolve; every call after that answers.
        let slow = true
        const waiting = []
        const finishResolve = () => {
            slow = false
            for (const resolve of waiting) resolve(happyContext)
        }
        const deps = makeDeps({
            inflight: new Map(),
            resolveContext: () =>
                slow
                    ? new Promise((resolve) => waiting.push(resolve))
                    : happyContext,
        })
        const handler = createReviewHandler(() => ({
            config: minimalConfig(),
            store,
            deps,
        }))
        const res = {
            status(c) {
                this.statusCode = c
                return this
            },
            json(b) {
                this.body = b
                return this
            },
        }
        let done = false
        const started = Date.now()
        const handled = handler(
            { body: { cwd: "/repo", trigger: "stop_hook" } },
            res,
            { config: minimalConfig(), deadline: Date.now() + 20 }
        ).then(() => {
            done = true
        })
        await new Promise((r) => setTimeout(r, 60))
        expect(res.body).toMatchObject({ code: "DEADLINE_EXCEEDED" })
        expect(Date.now() - started).toBeLessThan(1000)
        expect(done).toBe(false)
        finishResolve()
        await handled
        expect(done).toBe(true)
    })
})

describe("Stop hooks review the session's folder and its linked folders", () => {
    let store
    beforeEach(() => {
        store = makeStoreInMemory()
    })
    afterEach(() => rmSync(store.__dir, { recursive: true, force: true }))

    const app = {
        repo: "app",
        repoRoot: "/work/app",
        branch: "main",
        key: "/work/app|main",
    }
    const infra = {
        repo: "infra",
        repoRoot: "/work/tmp/infra",
        branch: "feat",
        key: "/work/tmp/infra|feat",
    }
    const contexts = { "/work/app": app, "/work/tmp/infra": infra }
    const resolveContext = ({ cwd }) => {
        if (!contexts[cwd]) throw new ContextError("NOT_A_GIT_REPO", "no")
        return contexts[cwd]
    }
    const pass = (ctx, status = "GOOD_TO_GO", extra = {}) => ({
        httpStatus: 200,
        body: {
            status,
            context: ctx,
            findings: [],
            blockingFindings: [],
            ...extra,
        },
    })

    test("with no linked folder it is exactly the single review", async () => {
        const runOne = jest.fn(async () => pass(app))
        const r = await reviewSessionFolders({
            body: { cwd: "/work/app", trigger: "stop_hook" },
            runOne,
            config: minimalConfig(),
            store,
            deps: { resolveContext },
        })
        expect(runOne).toHaveBeenCalledTimes(1)
        expect(r).toEqual(pass(app))
    })

    test("a cwd that doesn't resolve is left to the review to report", async () => {
        const runOne = jest.fn(async () => ({
            httpStatus: 400,
            body: { status: "ESCALATE" },
        }))
        await reviewSessionFolders({
            body: { cwd: "/nowhere", trigger: "stop_hook" },
            runOne,
            config: minimalConfig(),
            store,
            deps: { resolveContext },
        })
        expect(runOne).toHaveBeenCalledWith({
            cwd: "/nowhere",
            trigger: "stop_hook",
        })
    })

    test("linked folders are reviewed in parallel; one answer, metrics per folder, passed links settled", async () => {
        recordLink({ store, primary: app, secondary: infra })
        const started = []
        let releaseAll
        const gate = new Promise((r) => (releaseAll = r))
        const runOne = jest.fn(async (body) => {
            started.push(body.cwd)
            await gate
            return body.cwd === "/work/app"
                ? pass(app)
                : pass(infra, "ISSUES", {
                      blockingFindings: [
                          {
                              file: "main.tf",
                              line: 2,
                              severity: "major",
                              message: "open",
                          },
                      ],
                  })
        })
        const metrics = { record: jest.fn() }
        const pending = reviewSessionFolders({
            body: { cwd: "/work/app", session_id: "s", trigger: "stop_hook" },
            runOne,
            config: minimalConfig(),
            store,
            deps: { resolveContext },
            metrics,
        })
        await new Promise((r) => setImmediate(r))
        // Both started before either finished.
        expect(started).toEqual(["/work/app", "/work/tmp/infra"])
        releaseAll()
        const r = await pending
        expect(runOne.mock.calls[1][0]).toEqual({
            cwd: "/work/tmp/infra",
            session_id: "s",
            trigger: "stop_hook",
        })
        expect(r.metricsRecorded).toBe(true)
        expect(metrics.record).toHaveBeenCalledTimes(2)
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.blockingFindings[0].file).toBe("/work/tmp/infra/main.tf")
        expect(r.body.folders.map((f) => f.repoRoot)).toEqual([
            "/work/app",
            "/work/tmp/infra",
        ])
        // Still open: the link stays.
        expect(Object.keys(store.peek(app.key).linkedContexts)).toEqual([
            infra.key,
        ])
    })

    test("a linked folder that passes is unlinked; work left running at the deadline is awaited", async () => {
        recordLink({
            store,
            primary: app,
            secondary: infra,
            now: () => Date.now() - 1000,
        })
        let finished = false
        const runOne = async (body) =>
            body.cwd === "/work/app"
                ? pass(app)
                : {
                      ...pass(infra, "NO_CHANGES"),
                      background: new Promise((r) =>
                          setTimeout(() => {
                              finished = true
                              r({ background: null })
                          }, 5)
                      ),
                  }
        const r = await reviewSessionFolders({
            body: { cwd: "/work/app", trigger: "stop_hook" },
            runOne,
            config: minimalConfig(),
            store,
            deps: { resolveContext },
        })
        expect(r.body.folders).toHaveLength(2)
        expect(r.body.status).toBe("GOOD_TO_GO")
        expect(store.peek(app.key).linkedContexts).toEqual({})
        await r.background
        expect(finished).toBe(true)
    })

    test("at the deadline a slow folder doesn't hide another folder's blocking findings", async () => {
        recordLink({ store, primary: app, secondary: infra })
        let releaseInfra
        const deps = makeDeps({
            inflight: new Map(),
            // infra's git stalls past the deadline; app's review finishes.
            resolveContext: ({ cwd }) =>
                cwd === "/work/tmp/infra"
                    ? new Promise((r) => (releaseInfra = () => r(infra)))
                    : resolveContext({ cwd }),
            runAndParse: async () => ({
                status: "ISSUES",
                findings: [
                    {
                        file: "a.js",
                        line: 1,
                        severity: "major",
                        category: "bug",
                        message: "real bug",
                    },
                ],
                raw: { durationMs: 1, exitCode: 0, timedOut: false },
            }),
        })
        const handler = createReviewHandler(() => ({
            config: minimalConfig(),
            store,
            deps,
        }))
        const res = {
            status(c) {
                this.statusCode = c
                return this
            },
            json(b) {
                this.body = b
                return this
            },
        }
        const handled = handler(
            { body: { cwd: "/work/app", trigger: "stop_hook" } },
            res,
            { config: minimalConfig(), deadline: Date.now() + 200 }
        )
        await new Promise((r) => setTimeout(r, 400))
        expect(res.body.status).toBe("ISSUES")
        expect(res.body.blockingFindings.map((f) => f.file)).toEqual([
            "/work/app/a.js",
        ])
        expect(res.body.folders[1]).toMatchObject({
            repoRoot: "/work/tmp/infra",
            status: "ESCALATE",
            code: "DEADLINE_EXCEEDED",
        })
        releaseInfra()
        await handled
    })

    test("a link added while the session repo's review runs survives that review's save", async () => {
        // The review starts with one link in its snapshot.
        const web = {
            repo: "web",
            repoRoot: "/work/tmp/web",
            branch: "x",
            key: "/work/tmp/web|x",
        }
        recordLink({ store, primary: app, secondary: web })
        let release
        const deps = makeDeps({
            inflight: new Map(),
            resolveContext,
            runAndParse: () =>
                new Promise(
                    (r) =>
                        (release = () =>
                            r({
                                status: "GOOD_TO_GO",
                                findings: [],
                                raw: {
                                    durationMs: 1,
                                    exitCode: 0,
                                    timedOut: false,
                                },
                            }))
                ),
        })
        const review = handleReview({
            body: { cwd: "/work/app", trigger: "mcp_tool" },
            config: minimalConfig(),
            store,
            deps,
        })
        for (let i = 0; i < 50 && !release; i++) {
            await new Promise((r) => setTimeout(r, 5))
        }
        recordLink({ store, primary: app, secondary: infra })
        release()
        expect((await review).body.status).toBe("GOOD_TO_GO")
        expect(Object.keys(store.peek(app.key).linkedContexts)).toEqual([
            web.key,
            infra.key,
        ])
    })

    test("a linked folder whose review throws is reported as failed; the session's answer still comes back", async () => {
        recordLink({ store, primary: app, secondary: infra })
        const r = await reviewSessionFolders({
            body: { cwd: "/work/app", trigger: "stop_hook" },
            runOne: async (body) => {
                if (body.cwd === "/work/tmp/infra") throw new Error("disk full")
                return pass(app, "ISSUES", {
                    blockingFindings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "major",
                            message: "m",
                        },
                    ],
                })
            },
            config: minimalConfig(),
            store,
            deps: { resolveContext },
        })
        expect(r.body.status).toBe("ISSUES")
        expect(r.body.folders[1]).toMatchObject({
            status: "ESCALATE",
            code: "REVIEW_FAILED",
            reason: "review failed: disk full",
        })
        await r.background
    })

    test("resolving the session's repo past the deadline answers at once, pinned to that git call, without starting another", async () => {
        let release
        const slowResolve = jest.fn(
            () => new Promise((r) => (release = () => r(app)))
        )
        const runOne = jest.fn()
        const r = await reviewSessionFolders({
            body: { cwd: "/work/app", trigger: "stop_hook" },
            runOne,
            config: minimalConfig(),
            store,
            deps: { resolveContext: slowResolve },
            deadline: Date.now() + 20,
        })
        expect(r.body.code).toBe("DEADLINE_EXCEEDED")
        expect(runOne).not.toHaveBeenCalled()
        expect(slowResolve).toHaveBeenCalledTimes(1)
        let settled = false
        const pinned = r.background.then(() => (settled = true))
        await new Promise((res) => setTimeout(res, 10))
        expect(settled).toBe(false)
        release()
        await pinned
    })

    test("through the route: a Stop hook fans out, an agent's review never does", async () => {
        recordLink({ store, primary: app, secondary: infra })
        const deps = makeDeps({ resolveContext, inflight: new Map() })
        const handler = createReviewHandler(() => ({
            config: minimalConfig(),
            store,
            deps,
        }))
        const res = () => ({
            status(c) {
                this.statusCode = c
                return this
            },
            json(b) {
                this.body = b
                return this
            },
        })
        const stop = res()
        await handler(
            { body: { cwd: "/work/app", trigger: "stop_hook" } },
            stop,
            {
                config: minimalConfig(),
            }
        )
        expect(stop.body.folders.map((f) => f.repoRoot)).toEqual([
            "/work/app",
            "/work/tmp/infra",
        ])
        const agent = res()
        await handler(
            { body: { cwd: "/work/app", trigger: "mcp_tool" } },
            agent,
            {
                config: minimalConfig(),
            }
        )
        expect(agent.body.folders).toBeUndefined()
    })
})

describe("exclusion expiry helpers", () => {
    const DAY = 24 * 60 * 60 * 1000

    test("the TTL is three days", () => {
        expect(EXCLUSION_TTL_MS).toBe(3 * DAY)
    })

    test("exclusionExpiresAt prefers expiresAt, then excludedAt + TTL, else 0", () => {
        expect(exclusionExpiresAt({ expiresAt: 5, excludedAt: 1 })).toBe(5)
        expect(exclusionExpiresAt({ excludedAt: 10 })).toBe(10 + 3 * DAY)
        expect(exclusionExpiresAt({ file: "a", message: "m" })).toBe(0)
        expect(exclusionExpiresAt(null)).toBe(0)
    })

    test("activeExclusions keeps entries until their expiry instant", () => {
        const list = [
            { file: "a", message: "m", excludedAt: 0 },
            { file: "b", message: "n", excludedAt: 0, expiresAt: 10 * DAY },
            { file: "c", message: "o" },
        ]
        expect(activeExclusions(list, 3 * DAY - 1).map((e) => e.file)).toEqual([
            "a",
            "b",
        ])
        expect(activeExclusions(list, 3 * DAY).map((e) => e.file)).toEqual([
            "b",
        ])
        expect(activeExclusions(undefined, 0)).toEqual([])
    })
})
