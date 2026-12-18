/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

import {
    createStatusHandler,
    handleStatus,
    summarizeConfig,
    __test__,
} from "./status.js"

const { redactConfig, summarizeContext, archiveCountsByContext, REDACTED } =
    __test__

const minimalConfig = () => ({
    port: 7777,
    bind: "127.0.0.1",
    authToken: "SECRET-TOKEN-XYZ",
    allowedRoots: ["/Users/leo"],
    codex: {
        binary: "codex",
        model: "gpt-5-codex",
        reasoningEffort: "high",
        ignoreProjectRules: true,
        extraArgs: [],
    },
    limits: {
        maxCodexRounds: 5,
        maxBlocks: 6,
        idleResetMinutes: 10,
        codexTimeoutSeconds: 240,
        maxCodexOutputBytes: 1048576,
        maxPayloadBytes: 262144,
        maxFileBytes: 65536,
        maxFiles: 40,
    },
    ignorePaths: ["**/node_modules/**"],
    blockingSeverities: ["blocker", "major"],
    extraReviewerInstructions: null,
    reviewsDir: "./reviews",
    reviewsRetentionDays: null,
    logging: { dir: "~/.claude/logs", level: "info" },
})

describe("redactConfig", () => {
    test("replaces authToken with REDACTED", () => {
        const r = redactConfig(minimalConfig())
        expect(r.authToken).toBe(REDACTED)
    })

    test("collapses extraReviewerInstructions to '<set>' when present (drops content)", () => {
        const cfg = minimalConfig()
        cfg.extraReviewerInstructions = "Some sensitive project rule."
        const r = redactConfig(cfg)
        expect(r.extraReviewerInstructions).toBe("<set>")
        expect(JSON.stringify(r)).not.toMatch(/sensitive project rule/)
    })

    test("leaves non-sensitive fields intact", () => {
        const r = redactConfig(minimalConfig())
        expect(r.port).toBe(7777)
        expect(r.limits.maxCodexRounds).toBe(5)
        expect(r.codex.model).toBe("gpt-5-codex")
        expect(r.codex.reasoningEffort).toBe("high")
        expect(r.blockingSeverities).toEqual(["blocker", "major"])
    })

    test("tolerates null config", () => {
        expect(redactConfig(null)).toBeNull()
    })

    test("surfaces the gemini reviewer block (provider + model + effort + approvalMode + timeout)", () => {
        const cfg = {
            ...minimalConfig(),
            reviewer: {
                provider: "gemini",
                gemini: {
                    binary: "gemini",
                    model: "gemini-4-hydrogen",
                    effort: "high",
                    approvalMode: "plan",
                    timeoutSeconds: 600,
                    extraArgs: [],
                },
            },
        }
        const r = redactConfig(cfg)
        expect(r.reviewer.provider).toBe("gemini")
        expect(r.reviewer.gemini.model).toBe("gemini-4-hydrogen")
        expect(r.reviewer.gemini.effort).toBe("high")
        expect(r.reviewer.gemini.approvalMode).toBe("plan")
        expect(r.reviewer.gemini.timeoutSeconds).toBe(600)
    })

    test("reviewer.gemini is null when only the claude block is present", () => {
        const cfg = {
            ...minimalConfig(),
            reviewer: {
                provider: "claude",
                claude: {
                    binary: "claude",
                    model: "claude-opus-4-7",
                    effort: "high",
                    permissionMode: "bypassPermissions",
                    disallowedTools: [],
                    timeoutSeconds: 240,
                    extraArgs: [],
                },
            },
        }
        const r = redactConfig(cfg)
        expect(r.reviewer.gemini).toBeNull()
        expect(r.reviewer.opencode).toBeNull()
        expect(r.reviewer.claude).not.toBeNull()
    })

    test("surfaces the opencode reviewer block", () => {
        const opencode = {
            binary: "opencode",
            model: "opencode/gemini-4-neon",
            effort: null,
            timeoutSeconds: 600,
            extraArgs: ["--thinking"],
        }
        const r = redactConfig({
            ...minimalConfig(),
            reviewer: { provider: "opencode", opencode },
        })
        expect(r.reviewer.opencode).toEqual(opencode)
        const noEffort = redactConfig({
            ...minimalConfig(),
            reviewer: { provider: "opencode", opencode: { model: "m/x" } },
        })
        expect(noEffort.reviewer.opencode.effort).toBeNull()
    })
})

describe("summarizeContext", () => {
    test("lists the folders linked to a context, with their last edit", () => {
        const r = summarizeContext({
            key: "/w/app|main",
            repoRoot: "/w/app",
            branch: "main",
            linkedContexts: {
                "/w/tmp/infra|feat": {
                    repo: "infra",
                    repoRoot: "/w/tmp/infra",
                    branch: "feat",
                    linkedAt: 0,
                    lastChangeAt: Date.parse("2026-10-30T12:00:00.000Z"),
                },
                "/w/tmp/web|x": { repoRoot: "/w/tmp/web", branch: "x" },
            },
        })
        expect(r.linkedFolders).toEqual([
            {
                repoRoot: "/w/tmp/infra",
                branch: "feat",
                lastChangeAt: "2026-10-30T12:00:00.000Z",
            },
            { repoRoot: "/w/tmp/web", branch: "x", lastChangeAt: null },
        ])
        expect(summarizeContext({ key: "k" }).linkedFolders).toEqual([])
    })

    test("drops priorFindings array and files baseline; keeps counts and hashes (truncated)", () => {
        const r = summarizeContext({
            key: "/repo|main",
            repoRoot: "/Users/leo/work/repo",
            branch: "main",
            codexRounds: 3,
            blockCount: 2,
            lastResultStatus: "ISSUES",
            lastReviewedAt: 1779000000000,
            priorFindings: [
                { file: "a.js", line: 1, message: "x" },
                { file: "b.js", line: 2, message: "y" },
            ],
            lastBaseline: {
                headSha: "abc1234567890def",
                promptHash: "p1234567890abcdef1234567890abcdef",
                progressHash: "g1234567890abcdef1234567890abcdef",
                reviewConfigHash: "r1234567890abcdef1234567890abcdef",
                files: { modified: [], untracked: [] }, // dropped
                totalBytes: 8192,
                truncated: false,
            },
        })
        expect(r.codexRounds).toBe(3)
        expect(r.blockCount).toBe(2)
        expect(r.priorFindingsCount).toBe(2)
        expect("priorFindings" in r).toBe(false)
        expect(r.lastBaseline.headSha).toBe("abc123456789")
        expect(r.lastBaseline.promptHash.length).toBeLessThanOrEqual(16)
        // files NOT included.
        expect("files" in r.lastBaseline).toBe(false)
        expect(r.lastReviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
        expect(r.repo).toBe("repo")
    })

    test("tolerates a context with no lastBaseline / no lastReviewedAt", () => {
        const r = summarizeContext({
            key: "/x|main",
            repoRoot: "/x",
            branch: "main",
            codexRounds: 0,
            blockCount: 0,
            lastResultStatus: null,
            lastReviewedAt: 0,
            priorFindings: [],
            lastBaseline: null,
        })
        expect(r.lastBaseline).toBeNull()
        expect(r.lastReviewedAt).toBeNull()
        expect(r.priorFindingsCount).toBe(0)
    })
})

describe("archiveCountsByContext", () => {
    test("counts entries per context folder", () => {
        const list = [
            { context: "repo:main", name: "a.json" },
            { context: "repo:main", name: "b.json" },
            { context: "repo:feature__x", name: "c.json" },
        ]
        expect(archiveCountsByContext(list)).toEqual({
            "repo:main": 2,
            "repo:feature__x": 1,
        })
    })

    test("returns {} on null/empty input", () => {
        expect(archiveCountsByContext(null)).toEqual({})
        expect(archiveCountsByContext([])).toEqual({})
    })
})

describe("handleStatus", () => {
    test("returns the documented envelope shape with redaction", () => {
        const store = {
            list: () => [
                {
                    key: "/r|main",
                    repoRoot: "/r",
                    branch: "main",
                    codexRounds: 1,
                    blockCount: 0,
                    lastResultStatus: "GOOD_TO_GO",
                    lastReviewedAt: 1779000000000,
                    priorFindings: [],
                    lastBaseline: null,
                },
            ],
        }
        const archive = {
            list: () => [{ context: "r:main", name: "x.json" }],
        }
        const now = () => 1779000010000
        const startedAt = 1779000000000
        const out = handleStatus({
            store,
            archive,
            config: minimalConfig(),
            startedAt,
            now,
        })
        expect(out.ok).toBe(true)
        expect(out.uptimeSeconds).toBe(10)
        expect(out.contexts).toHaveLength(1)
        expect(out.contexts[0].repo).toBe("r")
        expect(out.archiveCounts).toEqual({ "r:main": 1 })
        expect(out.config.authToken).toBe(REDACTED)
        expect(JSON.stringify(out)).not.toMatch(/SECRET-TOKEN-XYZ/)
    })

    test("tolerates a store that has no list method", () => {
        const out = handleStatus({
            store: {},
            archive: null,
            config: minimalConfig(),
            startedAt: 0,
            now: () => 0,
        })
        expect(out.contexts).toEqual([])
        expect(out.archiveCounts).toEqual({})
    })
})

describe("summarizeConfig", () => {
    test("summarizeConfig picks codex sub-config and effort", () => {
        const cfg = {
            port: 7777,
            bind: "127.0.0.1",
            reviewer: { provider: "codex" },
            codex: { model: "gpt-5.5", reasoningEffort: "high" },
            limits: {
                codexTimeoutSeconds: 240,
                maxCodexRounds: 5,
                maxBlocks: 6,
            },
            allowedRoots: ["/r"],
            blockingSeverities: ["blocker", "major"],
        }
        const s = summarizeConfig(cfg, "0.1.0")
        expect(s.version).toBe("0.1.0")
        expect(s.provider).toBe("codex")
        expect(s.model).toBe("gpt-5.5")
        expect(s.effortOrMode).toBe("high")
        expect(s.reviewerTimeoutSeconds).toBe(240)
        expect(s.maxCodexRounds).toBe(5)
        expect(s.allowedRootsCount).toBe(1)
    })

    test("summarizeConfig picks claude sub-config and effort", () => {
        const cfg = {
            port: 7777,
            reviewer: {
                provider: "claude",
                claude: {
                    model: "claude-opus-4-7",
                    effort: "medium",
                    timeoutSeconds: 600,
                },
            },
            limits: { codexTimeoutSeconds: 240 },
        }
        const s = summarizeConfig(cfg, "0.1.0")
        expect(s.provider).toBe("claude")
        expect(s.model).toBe("claude-opus-4-7")
        expect(s.effortOrMode).toBe("medium")
        // claude's timeoutSeconds wins over the codex fallback.
        expect(s.reviewerTimeoutSeconds).toBe(600)
    })

    test("summarizeConfig picks the opencode sub-config", () => {
        const s = summarizeConfig(
            {
                reviewer: {
                    provider: "opencode",
                    opencode: {
                        model: "opencode/gemini-4-neon",
                        effort: "xhigh",
                        timeoutSeconds: 900,
                    },
                },
                limits: { codexTimeoutSeconds: 240 },
            },
            "0.1.0"
        )
        expect(s).toMatchObject({
            provider: "opencode",
            model: "opencode/gemini-4-neon",
            effortOrMode: "xhigh",
            reviewerTimeoutSeconds: 900,
        })
    })

    test("summarizeConfig picks the klaude sub-config", () => {
        const s = summarizeConfig(
            {
                reviewer: {
                    provider: "klaude",
                    claude: { model: "claude-opus-5", timeoutSeconds: 300 },
                    klaude: {
                        model: "claude-sonnet-5-5",
                        effort: "xhigh",
                        timeoutSeconds: 900,
                    },
                },
                limits: { codexTimeoutSeconds: 240 },
            },
            "0.1.0"
        )
        expect(s.provider).toBe("klaude")
        expect(s.model).toBe("claude-sonnet-5-5")
        expect(s.effortOrMode).toBe("xhigh")
        expect(s.reviewerTimeoutSeconds).toBe(900)
    })

    test("summarizeConfig picks gemini sub-config and its effort", () => {
        const cfg = {
            port: 7777,
            reviewer: {
                provider: "gemini",
                gemini: {
                    model: "gemini-4-carbon",
                    effort: "medium",
                    approvalMode: "plan",
                    timeoutSeconds: 600,
                },
            },
            limits: { codexTimeoutSeconds: 240 },
        }
        const s = summarizeConfig(cfg, "0.1.0")
        expect(s.provider).toBe("gemini")
        expect(s.model).toBe("gemini-4-carbon")
        expect(s.effortOrMode).toBe("medium")
        expect(s.reviewerTimeoutSeconds).toBe(600)
    })

    test("summarizeConfig surfaces hookFetchTimeoutSeconds=null when auto-derive is in effect", () => {
        const s = summarizeConfig({
            reviewer: { provider: "gemini", gemini: { model: "auto" } },
            hook: { fetchTimeoutSeconds: null },
            limits: { codexTimeoutSeconds: 240 },
        })
        // null is the documented "auto-derive in stop-review.mjs" signal —
        // we surface it verbatim rather than recomputing the derived
        // number here (which would drift if the derivation changes).
        expect(s.hookFetchTimeoutSeconds).toBeNull()
    })

    test("summarizeConfig surfaces a pinned hookFetchTimeoutSeconds", () => {
        const s = summarizeConfig({
            reviewer: { provider: "gemini", gemini: { model: "auto" } },
            hook: { fetchTimeoutSeconds: 800 },
            limits: { codexTimeoutSeconds: 240 },
        })
        expect(s.hookFetchTimeoutSeconds).toBe(800)
    })

    test("summarizeConfig defaults provider to codex when reviewer block is absent", () => {
        const s = summarizeConfig({
            port: 7777,
            codex: { model: "gpt-5.5", reasoningEffort: "high" },
            limits: { codexTimeoutSeconds: 240 },
        })
        expect(s.provider).toBe("codex")
        expect(s.model).toBe("gpt-5.5")
    })
})

describe("createStatusHandler", () => {
    test("reads its options per request and replies with handleStatus", () => {
        let version = "1.0.0"
        const handler = createStatusHandler(() => ({
            store: { list: () => [] },
            archive: null,
            config: { authToken: "secret" },
            startedAt: 0,
            version,
            now: () => 1000,
        }))
        const bodies = []
        const res = { json: (b) => bodies.push(b) }
        handler({}, res)
        version = "1.0.1"
        handler({}, res)
        expect(bodies.map((b) => b.version)).toEqual(["1.0.0", "1.0.1"])
        expect(bodies[0].config.authToken).not.toBe("secret")
    })
})

describe("handleStatus — shell state", () => {
    test("merges the shell's versions and reload state into the body", () => {
        const body = handleStatus({
            store: { list: () => [] },
            archive: null,
            config: {},
            startedAt: 0,
            now: () => 0,
            shell: {
                shellVersion: "s1",
                coreVersion: "c1",
                reload: { pending: null, history: [] },
            },
        })
        expect(body).toMatchObject({
            ok: true,
            shellVersion: "s1",
            coreVersion: "c1",
            reload: { pending: null },
        })
    })
})
