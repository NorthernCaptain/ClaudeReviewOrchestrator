/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

import { createHash } from "node:crypto"
import {
    contextErrorStatus,
    ContextError,
    isGitTimeout,
    resolveContext,
} from "./context.js"
import {
    buildPayload,
    currentHeadSha,
    isWorkingTreeClean,
    resolveFallbackBase,
    sanitizeFindingPath,
} from "./diff.js"
import { pickReviewer, providerCfg, wrapPrompt } from "./reviewer.js"
import { loadProjectConfig, mergeWithGlobal } from "./project-config.js"
import { combineResults, linksOf, runFolders, settleLinks } from "./linked.js"

// Tail a string buffer for log lines — the reviewer's stderr is the
// gold for debugging auth/quota/network failures and we want it in
// the pipeline log without overflowing it. 800 bytes is enough for
// the "ERROR: ..." line + a bit of surrounding context.
const tailBytes = (s, n = 800) => {
    if (typeof s !== "string") return ""
    if (s.length <= n) return s
    return "…" + s.slice(-n)
}

const short = (s, n = 12) =>
    typeof s === "string" && s.length > n ? s.slice(0, n) : (s ?? null)

// Stable hash of the review-policy fields that change the meaning of a
// review result without necessarily changing the prompt bytes. Kept in
// the baseline for display and the archive; since the hot-reload work
// the cache is gated by computeReviewKey, which covers all of this and
// more (effort, the whole effective config, the review code).
//
// Notably included:
//   * blockingSeverities — flips between blocking and informational.
//   * extraReviewerInstructions — changes what the reviewer is told.
//   * ignorePaths — could affect which files Codex even sees.
//   * review-shaping limits — could cause different truncation behavior.
// Excluded: per-call body.extra_instructions (changes per request and is
// out of band with persistent state).
export const computeReviewConfigHash = (config, providerOverride = null) => {
    const blockingSeverities = [...(config.blockingSeverities ?? [])].sort()
    const ignorePaths = [...(config.ignorePaths ?? [])].sort()
    // The effective reviewer for THIS request: a per-call MCP override
    // wins, else the server's configured provider. The provider (and
    // its model) is part of the review policy — a different reviewer can
    // legitimately reach a different verdict on the same diff. Omitting
    // it let a cache hit (NO_CHANGES / NO_PROGRESS / CODEX_ERROR_CACHED)
    // return the PREVIOUS provider's result after `setprovider.sh` or a
    // per-call `provider` override, silently defeating the switch.
    const provider = providerOverride ?? config.reviewer?.provider ?? "codex"
    const providerModel = providerCfg(provider, config)?.model ?? null
    const policy = {
        blockingSeverities,
        ignorePaths,
        extraReviewerInstructions: config.extraReviewerInstructions ?? null,
        limits: {
            maxPayloadBytes: config.limits?.maxPayloadBytes ?? null,
            maxFileBytes: config.limits?.maxFileBytes ?? null,
            maxFiles: config.limits?.maxFiles ?? null,
        },
        // Toggling head-fallback changes WHICH diff the reviewer sees,
        // so a cached baseline from before the flip is no longer
        // comparable. Including it here invalidates the cache on
        // flip, forcing a fresh review.
        fallbackToHead: config.payload?.fallbackToHead === true,
        // Effective reviewer + model. A provider switch (server-wide or
        // per-call) invalidates the cached baseline so the newly
        // selected reviewer actually runs.
        provider,
        providerModel,
    }
    return createHash("sha256").update(JSON.stringify(policy)).digest("hex")
}

const stableStringify = (value) => {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
    if (value && typeof value === "object") {
        return `{${Object.keys(value)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
            .join(",")}}`
    }
    return JSON.stringify(value ?? null)
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex")

// The config a verdict depends on: everything the pipeline reads to
// review (reviewer, model, effort, limits, severities, ignore paths,
// payload options, extra instructions). Server plumbing (address, token,
// logging, reload, hook) is left out.
export const REVIEW_CONFIG_KEYS = Object.freeze([
    "codex",
    "reviewer",
    "limits",
    "ignorePaths",
    "blockingSeverities",
    "extraReviewerInstructions",
    "payload",
])

// What a verdict depends on besides the diff (hot-reload plan §5.5): the
// effective provider (a per-call override included), the effective
// config (the pinned global config merged with .review-orchestrator.json),
// the review code (reviewVersion) and the shell (shellVersion). Every
// persisted cache shortcut requires it to match, and it's part of the
// duplicate key. Caller extras are separate (extrasHash). The rules'
// text is in it too: a rulesFile edit leaves config and code unchanged.
export const computeReviewKey = ({
    config,
    provider,
    reviewVersion = null,
    shellVersion = null,
    rulesHash = null,
}) =>
    sha256(
        stableStringify({
            provider,
            config: Object.fromEntries(
                REVIEW_CONFIG_KEYS.map((k) => [k, config?.[k] ?? null])
            ),
            reviewVersion,
            shellVersion,
            rulesHash,
        })
    )

// The caller's own guidance; null when there's none (every Stop hook).
export const computeExtrasHash = (extras) =>
    typeof extras === "string" && extras.length > 0 ? sha256(extras) : null

// Decision Q8: a request with extras needs a baseline reached with the
// same extras; one without also accepts a PASSING baseline reached with
// any, since a pass under extra guidance counts as reviewed.
const extrasAccepted = (baseline, extrasHash, passing) =>
    (baseline.extrasHash ?? null) === extrasHash ||
    (extrasHash === null && passing)

const isPassing = (status) =>
    status === "GOOD_TO_GO" || status === "GOOD_TO_GO_WITH_NOTES"

// When prior findings shaped `payload`, builds the prior-free payload —
// what the next request builds once a passing review clears them. Called
// only once a reviewer run is certain (after the cache short-circuits and
// round cap), right before it starts. It is an independent build, so an
// edit landing between the two is caught by showsNothingUnreviewed.
const buildPriorFreePayload = async ({
    build,
    repoRoot,
    config,
    payload,
    git,
    log,
}) => {
    if ((payload.priorFindingPaths?.length ?? 0) === 0) return null
    try {
        return await build({ repoRoot, config, priorFindings: [], git })
    } catch (err) {
        if (isGitTimeout(err)) throw err
        log.warn(
            { err: err?.message },
            "prior-free payload build failed; next review will not short-circuit"
        )
        return null
    }
}

// Reviewer runs since the last pass, counting this one. Contexts saved
// before attemptsSincePass existed start from their current round.
const nextAttempt = (state) =>
    (state.attemptsSincePass ?? state.codexRounds ?? 0) + 1

// Same HEAD and the same diff reference. With head-fallback the diff is
// against a merge-base that can move while HEAD stays put, and a file
// omitted by maxFiles can then diff differently with unchanged bytes,
// modes and header. Baselines predating `source` were working-tree.
const sameCommitRange = (a, b) =>
    typeof a.headSha === "string" &&
    a.headSha === b.headSha &&
    (a.source ?? "working-tree") === (b.source ?? "working-tree") &&
    (a.baseSha ?? null) === (b.baseSha ?? null)

const allSeenIn = (candidate, reviewed) => {
    if (!Array.isArray(candidate) || !Array.isArray(reviewed)) return false
    const seen = new Set(reviewed)
    return candidate.every((h) => seen.has(h))
}

// True when the reviewer already saw everything `candidate` captures:
// same commit and range, and every prompt block and per-path fingerprint
// (content, mode, rename source) also in `reviewed`. Dropping prior
// findings only removes paths, so anything new means either freed budget
// exposed an omitted file or the tree changed between the two builds.
// Missing lists can't prove it, so they count as unreviewed.
// A candidate's header-only markers don't count: they show none of a
// path's content (its fingerprint must still match). A prior file
// counting against maxFiles again turns a path the reviewer saw in full
// into such a marker.
const showsNothingUnreviewed = (candidate, reviewed) => {
    if (!Array.isArray(candidate.blockHashes)) return false
    const markers = new Set(candidate.markerBlockHashes ?? [])
    return (
        sameCommitRange(candidate, reviewed) &&
        allSeenIn(
            candidate.blockHashes.filter((h) => !markers.has(h)),
            reviewed.blockHashes
        ) &&
        allSeenIn(candidate.contentHashes, reviewed.contentHashes)
    )
}

// Concatenate the project-config static directive and the per-call
// extra_instructions, in that order. Project guidance comes first so the
// caller's request layers on top of the project's review baseline.
const combineExtras = (projectExtras, callerExtras) => {
    const a =
        typeof projectExtras === "string" && projectExtras.length > 0
            ? projectExtras
            : null
    const b =
        typeof callerExtras === "string" && callerExtras.length > 0
            ? callerExtras
            : null
    if (a && b) return `${a}\n\n${b}`
    return a ?? b ?? null
}

// The set of repo-relative paths that the current payload exposes to Codex.
// Codex findings referencing anything outside this set are dropped.
const collectPayloadPaths = (payload) => {
    const set = new Set()
    for (const f of payload.files?.modified ?? []) {
        if (f?.path) set.add(f.path)
    }
    for (const f of payload.files?.untracked ?? []) {
        if (f?.path) set.add(f.path)
    }
    for (const p of payload.files?.deleted ?? []) {
        if (p) set.add(p)
    }
    for (const r of payload.files?.renamed ?? []) {
        if (r?.from) set.add(r.from)
        if (r?.to) set.add(r.to)
    }
    for (const f of payload.files?.priorFindingContext ?? []) {
        if (f?.path) set.add(f.path)
    }
    return set
}

// Sanitize a finding path (path-traversal guard already done at storage
// time, but Codex's fresh output also passes through here) AND check the
// payload-set membership rule. Returns the safe finding (with normalized
// `file`) or null.
const acceptFinding = (finding, payloadPaths, repoRoot) => {
    if (!finding || typeof finding.file !== "string") return null
    const safe = sanitizeFindingPath(finding.file, repoRoot)
    if (safe === null) return null
    if (!payloadPaths.has(safe)) return null
    return { ...finding, file: safe }
}

const partitionFindings = (findings, payloadPaths, repoRoot) => {
    const kept = []
    const dropped = []
    for (const f of findings ?? []) {
        const accepted = acceptFinding(f, payloadPaths, repoRoot)
        if (accepted) kept.push(accepted)
        else dropped.push(f)
    }
    return { kept, dropped }
}

// The reviewer's findings the server keeps for this payload ({ kept,
// dropped }): safe repo-relative paths of files in the payload only.
export const filterPayloadFindings = (findings, payload, repoRoot) =>
    partitionFindings(findings, collectPayloadPaths(payload), repoRoot)

// Re-validate cached state findings before they leave the server. Legacy
// or corrupt state could carry unsafe paths; this is the defensive read
// counterpart to the storage-side sanitization. No payload-membership
// check here — cached findings already passed it when they entered state
// and the same files are force-included in this round's payload.
const resanitizeCached = (findings, repoRoot) => {
    const out = []
    for (const f of findings ?? []) {
        if (!f || typeof f.file !== "string") continue
        const safe = sanitizeFindingPath(f.file, repoRoot)
        if (safe === null) continue
        out.push({ ...f, file: safe })
    }
    return out
}

const computeBlocking = (findings, blockingSeverities) => {
    const set = new Set(blockingSeverities)
    return findings.filter((f) => set.has(f.severity))
}

// Stable match key for user exclusions (v1.1). We deliberately do NOT
// include line number — the same issue can shift lines as the user
// edits the code, and an exclusion should survive that.
export const exclusionMatchKey = (file, message) => `${file}\n${message}`

// Exclusions are temporary (core/exclusions.js adds them).
export const EXCLUSION_TTL_MS = 3 * 24 * 60 * 60 * 1000

// Entries written before the TTL carry only excludedAt.
export const exclusionExpiresAt = (e) => {
    if (Number.isFinite(e?.expiresAt)) return e.expiresAt
    if (Number.isFinite(e?.excludedAt)) return e.excludedAt + EXCLUSION_TTL_MS
    return 0
}

export const activeExclusions = (list, nowMs) =>
    Array.isArray(list) ? list.filter((e) => exclusionExpiresAt(e) > nowMs) : []

// Drop findings whose (file, message) match any user exclusion. Used
// both when saving priorFindings (so NO_PROGRESS doesn't fire on
// excluded items) and when exposing the cached list to clients.
const filterByExclusions = (findings, exclusions) => {
    if (!Array.isArray(exclusions) || exclusions.length === 0) return findings
    const set = new Set(
        exclusions
            .filter(
                (e) =>
                    e &&
                    typeof e.file === "string" &&
                    typeof e.message === "string"
            )
            .map((e) => exclusionMatchKey(e.file, e.message))
    )
    if (set.size === 0) return findings
    return findings.filter(
        (f) => !set.has(exclusionMatchKey(f?.file, f?.message))
    )
}

// Derive the public status from kept findings and the blocking subset.
// Codex never returns GOOD_TO_GO_WITH_NOTES itself — that's a server-side
// notion based on severity classification.
const derivePublicStatus = ({ kept, blocking }) => {
    if (kept.length === 0) return "GOOD_TO_GO"
    if (blocking.length === 0) return "GOOD_TO_GO_WITH_NOTES"
    return "ISSUES"
}

const envelope = (status, extra = {}) => ({
    status,
    findings: [],
    blockingFindings: [],
    droppedFindings: [],
    ...extra,
})

// Request deadlines (hot-reload plan §5.5) bound the response, never the
// review: a request that runs out of time answers this quietly, nothing
// is cached, and the review it waited on (or its own) carries on.
const deadlineExceeded = (reason) => ({
    httpStatus: 200,
    body: envelope("ESCALATE", {
        code: "DEADLINE_EXCEEDED",
        reason,
        notifyUser: false,
    }),
})

const TIMED_OUT = Symbol("timed out")

const raceDeadline = (promise, deadline, now) =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => resolve(TIMED_OUT),
            Math.max(0, deadline - now())
        )
        promise.then(
            (value) => {
                clearTimeout(timer)
                resolve(value)
            },
            (err) => {
                clearTimeout(timer)
                reject(err)
            }
        )
    })

// Requests sharing a pipeline: a queued request is abandoned at its
// deadline only when nobody else waits on its result. The shell owns the
// live map (deps.joinCounts), shared like the in-flight map it describes
// across every core instance; this one is the fallback for unit tests.
const defaultJoinCounts = new WeakMap()

// ESCALATE notification gate (v0.1.14).
//
// Returns true only when ALL of:
//   1. The trigger is a Stop hook — only that path can act on
//      notifyUser=true (by emitting a decision:"block" reason).
//      Manual MCP request_review calls hand the response straight
//      back to Claude; gating them would silently consume the
//      single notification per failure run before the Stop hook
//      ever gets to use it.
//   2. The context's gate hasn't already been set by a prior Stop
//      hook in this failure run.
//
// At-most-once-per-failure-run notification, scoped to Stop hooks.
const computeNotifyUser = (state, trigger) =>
    isStopHook(trigger) && state.escalateNotified !== true

// Auth-class transient failure detection. When CODEX_ERROR's reason
// matches one of these patterns, the failure is almost certainly
// going to vanish once the user fixes the credential — so we
// deliberately DON'T save the cached-ESCALATE baseline. That way the
// next Stop after the user re-authenticates re-spawns the reviewer
// instead of returning the stale cached failure.
const AUTH_ERROR_PATTERNS = [
    /usage limit/i,
    /api[_-]?key/i,
    /not logged in/i,
    /unauthor/i,
    /rate limit/i,
    /\bquota\b/i,
]
const isTransientAuthError = (reason, stderr = "") => {
    const text = `${reason ?? ""}\n${stderr ?? ""}`
    return AUTH_ERROR_PATTERNS.some((re) => re.test(text))
}

const errorToEscalate = (err) => {
    if (isGitTimeout(err)) {
        return envelope("ESCALATE", {
            reason: err.message,
            code: "GIT_TIMEOUT",
        })
    }
    if (err instanceof ContextError) {
        return envelope("ESCALATE", { reason: err.message, code: err.code })
    }
    return envelope("ESCALATE", {
        reason: err?.message ?? "unknown error",
        code: "INTERNAL_ERROR",
    })
}

const contextSummary = (context) => ({
    repo: context.repo,
    repoRoot: context.repoRoot,
    branch: context.branch,
    key: context.key,
})

const baselineSummary = (
    payload,
    { reviewConfigHash = null, reviewKey = null, extrasHash = null } = {}
) => ({
    headSha: payload.headSha,
    promptHash: payload.promptHash,
    progressHash: payload.progressHash,
    // For display and the archive; reviewKey is what gates the cache.
    reviewConfigHash,
    reviewKey,
    extrasHash,
    files: payload.files,
    totalBytes: payload.totalBytes,
    truncated: payload.truncated,
    // "working-tree" | "head-fallback" — only set when the payload
    // came from a commit range (working tree was clean and the
    // fallback flag was on). null on older payloads.
    source: payload.source ?? null,
    baseSha: payload.baseSha ?? null,
})

// Compact reviewer summary embedded in the /review response body.
// Field stays named "codex" in the envelope for back-compat with
// existing hook + MCP clients; the `provider` sub-field is the new
// way for callers to render provider-aware messages (e.g. the Stop
// hook's block-reason header).
const codexSummary = (codexResult, providerName = null) => {
    const raw = codexResult.raw ?? {}
    return {
        provider: providerName,
        durationMs: raw.durationMs,
        exitCode: raw.exitCode,
        timedOut: raw.timedOut,
    }
}

const stateSummary = (state) => ({
    codexRounds: state.codexRounds,
    blockCount: state.blockCount,
    lastResultStatus: state.lastResultStatus,
})

// Returns true iff the caller wants Stop-hook-style accounting (cap check,
// blockCount consumption, decision:"block" on ISSUES).
const isStopHook = (trigger) => trigger === "stop_hook"

// archive.write logs its own errors and returns {ok: boolean, error?}.
// We still wrap defensively: if an injected mock or a future bug throws
// in a way archive.write doesn't catch, we don't want the review path
// itself to crash. Any caught error is logged via the archive's own
// logger when it has one, otherwise dropped (which is the legacy
// behavior).
const safeArchive = (archive, args) => {
    if (!archive) return
    try {
        archive.write(args)
    } catch {
        // archive.write should not throw; this is a backstop.
    }
}

const noopLogger = { info() {}, warn() {}, error() {} }

// In-flight review tracker. Maps the full result-sharing key
// (context|force|provider) → Promise<{httpStatus,body}>. When a second
// IDENTICAL /review arrives while the first is still running, the
// second caller attaches to the first promise instead of starting a
// parallel reviewer. Cleared in `finally` so a failed review doesn't
// poison the slot.
//
// Module-scope by design: this is per-server-process. Tests inject their
// own Map via `deps.inflight` for isolation.
export const defaultInflight = new Map()

// Per-context serialization chain. Maps context.key → Promise of the
// last-queued pipeline for that context. A review's read-modify-write of
// stored state (store.get → store.save full-replacement) is NOT safe to
// run concurrently with another review for the same context: the last
// finisher would clobber counters / priorFindings / lastBaseline. The
// result-sharing key (above) intentionally differs by force/provider, so
// a force or provider-switched request does NOT attach — it would
// otherwise run a second state-mutating pipeline in parallel. To keep
// state mutations serialized while still allowing distinct results, each
// non-attaching pipeline chains AFTER the current context tail and only
// touches state once its predecessor has finished. Distinct contexts
// keep independent tails and still run in parallel.
//
// Tests inject their own Map via `deps.contextChains` for isolation.
export const defaultContextChains = new Map()

// Observability registry for in-flight reviews (v0.1.28). Parallel to
// `inflight` (which holds promises for dedup), this maps the same
// result-sharing key → { contextKey, repo, branch, provider, force,
// startedAt } so the dashboard can show what's running right now without
// unwrapping promises. Entry added when a pipeline registers, removed in
// the same `finally` as the inflight slot.
//
// Tests inject their own Map via `deps.inflightMeta`.
export const defaultInflightMeta = new Map()

// Snapshot the in-flight registry for the dashboard / GET /inflight.
// Returns one row per running review with elapsedMs computed against
// `now`, oldest first.
export const snapshotInFlight = (now = Date.now, meta = defaultInflightMeta) =>
    [...meta.values()]
        .map((m) => ({
            contextKey: m.contextKey,
            repo: m.repo,
            branch: m.branch,
            provider: m.provider,
            force: m.force === true,
            startedAt: m.startedAt,
            elapsedMs: Math.max(0, now() - m.startedAt),
        }))
        .sort((a, b) => a.startedAt - b.startedAt)

// `schema` is the core's output schema (schema.js createOutputSchema).
export const handleReview = async ({
    body,
    config,
    store,
    archive = null,
    logger = noopLogger,
    deps = {},
    schema = null,
    // The core's review rules (rules.js); null reviews without them.
    rules = null,
    // The running core's versions: for the review key and duplicate key.
    reviewVersion = null,
    shellVersion = null,
    coreVersion = null,
    // When the response is due (Stop hooks); null waits for the result.
    deadline = null,
    now = Date.now,
    requestId = null,
}) => {
    // The shell-issued config pinned at admission. Reviewer binaries are
    // resolved from it (spawnTool), never from a merged or live copy.
    const pinnedConfig = config
    // Bind requestId so every log line through this request is correlatable
    // with the access-log entry the http-log middleware emits. The
    // child binding is extended once the context resolves so every
    // subsequent line carries repo / branch / cwd without restating them
    // at each call site.
    let log = logger.child
        ? logger.child({ requestId, component: "review" })
        : logger

    const force = body?.force === true
    const providerOverride =
        typeof body?.provider === "string" && body.provider.length > 0
            ? body.provider
            : null

    log.info(
        {
            cwd: body?.cwd,
            trigger: body?.trigger ?? "manual",
            sessionId: body?.session_id ?? null,
            hasExtraInstructions:
                typeof body?.extra_instructions === "string" &&
                body.extra_instructions.length > 0,
            force,
            providerOverride,
        },
        "review request received"
    )

    const cwd = body?.cwd
    if (!cwd) {
        log.warn({}, "review: missing cwd")
        return {
            httpStatus: 400,
            body: envelope("ESCALATE", {
                reason: "cwd is required in the request body",
                code: "INVALID_REQUEST",
            }),
        }
    }

    let context
    try {
        context = await (deps.resolveContext ?? resolveContext)({
            cwd,
            allowedRoots: config.allowedRoots,
            git: deps.git,
        })
    } catch (err) {
        const httpStatus = contextErrorStatus(err)
        log.warn(
            { err: err?.message, code: err?.code, httpStatus, cwd },
            "context resolution failed"
        )
        return { httpStatus, body: errorToEscalate(err) }
    }
    log.info(
        {
            repo: context.repo,
            branch: context.branch,
            repoRoot: context.repoRoot,
            contextKey: context.key,
        },
        "context resolved"
    )

    // Rebind log so every subsequent line carries the context fields —
    // looking at a single "spawning reviewer" or "review result" line is
    // enough to know which repo and branch were being reviewed without
    // cross-referencing requestId back to the "context resolved" entry.
    if (log.child) {
        log = log.child({
            repo: context.repo,
            branch: context.branch,
            cwd: context.repoRoot,
        })
    }

    // In-flight dedup. Claude Code re-fires the Stop hook on subsequent
    // stop events even while the previous hook invocation is still
    // waiting on /review — without dedup we'd spawn a parallel reviewer
    // for the same repo+branch, doubling cost and confusing state. The
    // second (and Nth) caller attaches to the first promise and gets
    // the same {httpStatus, body} back. Map entries are removed in
    // finally so the next request is free to spin up a fresh review.
    // Dedup key includes force + the EFFECTIVE provider (per-call
    // override, else the live server default). A `force:true` or
    // `provider`-override request promises a fresh / provider-specific
    // run, so it must NOT attach to (or be served by) an ordinary
    // in-flight review for the same context. Using the effective
    // provider (not just the per-call override) also means a live
    // `PUT /provider` switch made while a review is in flight takes
    // effect on the next plain request instead of attaching to the
    // old provider's running promise. Two identical plain requests
    // under the same provider still share one pipeline.
    const inflight = deps.inflight ?? defaultInflight
    const contextChains = deps.contextChains ?? defaultContextChains
    const inflightMeta = deps.inflightMeta ?? defaultInflightMeta
    const joinCounts = deps.joinCounts ?? defaultJoinCounts

    // Anti-clobber save (v1.1.2): a long review captures state at its
    // start; if the user mutates the persisted context mid-run via
    // POST /dashboard/exclusions, the final review-result save would
    // spread the stale snapshot back and silently lose that mutation.
    // Every store.save inside the review pipeline goes through this
    // wrapper instead — it re-reads the LATEST exclusions out of the
    // store (peek doesn't trigger idle reset) and forces them into
    // the write, also re-filtering any priorFindings being saved so
    // a freshly-excluded entry doesn't sneak back into the cache.
    // Set once the pipeline loads `state` — saveContext compares
    // against it to detect a mid-run exclusion mutation and preserve
    // its cache invalidation (see comment in saveContext below).
    let snapshotExclusions = []
    const saveContext = (key, writes) => {
        const fresh = store.peek ? store.peek(key) : null
        const freshExclusions = activeExclusions(
            Array.isArray(fresh?.exclusions)
                ? fresh.exclusions
                : (writes.exclusions ?? []),
            now()
        )
        const out = { ...writes, exclusions: freshExclusions }
        // Links (linked.js) are written by change notifications and MCP
        // calls while this review runs; the snapshot it started from must
        // not undo them.
        if (fresh && "linkedContexts" in fresh) {
            out.linkedContexts = fresh.linkedContexts
        } else {
            delete out.linkedContexts
        }
        // Cache-invalidation preservation (v1.1.6). If exclusions
        // changed DURING the review, the prompt the reviewer saw
        // referenced the OLD list, so the just-computed baseline is
        // tainted — caching it would let the NEXT Stop fast-path
        // NO_CHANGES on a verdict the reviewer wouldn't reach with
        // the current list. handleExclusionMutation already set
        // dirtySinceLastReview=true + lastBaseline=null on mutation;
        // re-apply those here so the review's terminal save doesn't
        // clobber that invalidation back to a clean baseline.
        const startKey = JSON.stringify(snapshotExclusions)
        const freshKey = JSON.stringify(freshExclusions)
        if (startKey !== freshKey) {
            out.dirtySinceLastReview = true
            out.lastBaseline = null
        }
        if (Array.isArray(out.priorFindings) && freshExclusions.length > 0) {
            out.priorFindings = filterByExclusions(
                out.priorFindings,
                freshExclusions
            )
        }
        return store.save(key, out)
    }
    // Per-repo overrides via .review-orchestrator.json at the repo root,
    // read before duplicate matching so a request whose effective config
    // differs never joins a review running under other settings. The file
    // is optional; loadProjectConfig returns null when missing or invalid
    // (after logging) so the loop keeps running on the global config.
    // Project keys win per key for limits and replace wholesale for
    // ignorePaths / blockingSeverities / extraReviewerInstructions.
    const projectConfig = (deps.loadProjectConfig ?? loadProjectConfig)({
        repoRoot: context.repoRoot,
        logger: log,
    })
    config = mergeWithGlobal(config, projectConfig)
    // Read per review: config.reviewer.rulesFile can change between two.
    let reviewRules = null
    try {
        reviewRules = rules ? rules.resolve(config) : null
    } catch (err) {
        log.error(
            { err: err?.message, rulesFile: config.reviewer?.rulesFile },
            "review rules unreadable"
        )
        return {
            httpStatus: 500,
            body: envelope("ESCALATE", {
                reason: err?.message ?? "review rules unreadable",
                code: err?.code ?? "REVIEW_RULES_UNREADABLE",
            }),
        }
    }
    const effectiveProvider =
        providerOverride ?? config.reviewer?.provider ?? "codex"
    const cacheKeys = {
        reviewConfigHash: computeReviewConfigHash(config, providerOverride),
        reviewKey: computeReviewKey({
            config,
            provider: effectiveProvider,
            reviewVersion,
            shellVersion,
            rulesHash: reviewRules?.hash ?? null,
        }),
        extrasHash: computeExtrasHash(body?.extra_instructions),
    }
    const { reviewConfigHash, reviewKey, extrasHash } = cacheKeys
    log.info(
        {
            hasProjectConfig: Boolean(projectConfig),
            reviewConfigHash: short(reviewConfigHash, 16),
            reviewKey: short(reviewKey, 16),
            hasExtras: extrasHash !== null,
            blockingSeverities: config.blockingSeverities,
            ignorePathsCount: config.ignorePaths?.length ?? 0,
            extraReviewerInstructionsSet: Boolean(
                config.extraReviewerInstructions
            ),
            rules: reviewRules
                ? {
                      source: reviewRules.source,
                      hash: short(reviewRules.hash, 16),
                  }
                : null,
        },
        "config resolved"
    )
    // Joining needs the same review key, the same caller extras and the
    // same core: anything else queues on the context chain instead.
    const inflightKey = `${context.key}|force=${force}|provider=${effectiveProvider}|key=${short(reviewKey, 16)}|extras=${short(extrasHash, 16) ?? "-"}|core=${coreVersion ?? "-"}`
    const existing = inflight.get(inflightKey)
    if (existing) {
        log.info(
            { contextKey: context.key, inflightKey, attached: true },
            "attached to in-flight review"
        )
        // Every joiner counts, so the owner never abandons a pipeline
        // someone else is waiting on.
        joinCounts.set(existing, (joinCounts.get(existing) ?? 0) + 1)
        try {
            if (deadline === null) return await existing
            const outcome = await raceDeadline(existing, deadline, now)
            // Only this waiter stops; the review goes on for its owner.
            return outcome === TIMED_OUT
                ? deadlineExceeded(
                      "the review this request joined is still running"
                  )
                : outcome
        } finally {
            joinCounts.set(existing, joinCounts.get(existing) - 1)
        }
    }

    // Serialize against any pipeline already queued for this context.
    // We capture the current tail BEFORE installing ourselves as the new
    // tail, then await it (ignoring its outcome) before touching state.
    const prevTail = contextChains.get(context.key) ?? Promise.resolve()
    const serialized = prevTail !== undefined && contextChains.has(context.key)

    let started = false
    let abandoned = false
    const pipelinePromise = (async () => {
        // Wait for any in-progress same-context review to finish so our
        // store.get → store.save sequence never races with theirs. We
        // swallow the predecessor's result/errors — we only care that it
        // has released the context.
        await prevTail.catch(() => {})
        // Abandoned at its deadline while still queued: never runs.
        if (abandoned) return deadlineExceeded("abandoned while queued")
        started = true
        if (serialized) {
            log.info(
                { contextKey: context.key, inflightKey },
                "serialized behind in-flight same-context review"
            )
        }
        const trigger = body?.trigger ?? "manual"
        let state = store.get(context)
        // Expired exclusions leave the list as an Include click would,
        // dropping the cached verdict that may hide their findings.
        const storedExclusions = Array.isArray(state.exclusions)
            ? state.exclusions
            : []
        const unexpired = activeExclusions(storedExclusions, now())
        if (unexpired.length !== storedExclusions.length) {
            const writes = {
                exclusions: unexpired,
                dirtySinceLastReview: true,
                lastBaseline: null,
            }
            store.save(context.key, writes)
            state = { ...state, ...writes }
            log.info(
                { expired: storedExclusions.length - unexpired.length },
                "expired exclusions removed"
            )
        }
        // Snapshot exclusions for saveContext's mid-run-drift check.
        snapshotExclusions = Array.isArray(state.exclusions)
            ? state.exclusions
            : []
        log.info(
            {
                codexRounds: state.codexRounds,
                blockCount: state.blockCount,
                lastResultStatus: state.lastResultStatus,
                priorFindingsCount: Array.isArray(state.priorFindings)
                    ? state.priorFindings.length
                    : 0,
                hasLastBaseline: Boolean(state.lastBaseline),
                dirtySinceLastReview: state.dirtySinceLastReview,
            },
            "state loaded"
        )

        // Change-notification fast path. A /notify-change ping (dirty
        // flag) goes straight to payload build + review. Without one we
        // can't trust that nothing changed — Bash-run scripts, IDEs and
        // terminals edit files without firing the PostToolUse hook — so
        // only short-circuit NO_CHANGES when git confirms HEAD hasn't
        // moved AND the working tree is clean. Anything else falls
        // through to buildPayload, whose progressHash comparison
        // returns NO_CHANGES only if the reviewable diff is unchanged.
        //
        // We only fast-path off of terminal-success states. ISSUES /
        // ESCALATE / NO_PROGRESS land in the existing post-buildPayload
        // cache logic so their semantics (cached-blocking, cached-
        // escalate, blockCount accounting) stay intact.
        // force=true (v0.1.18): caller demanded a fresh reviewer run.
        // Skip every short-circuit (fast-path, NO_CHANGES, NO_PROGRESS,
        // CODEX_ERROR_CACHED) and every safety cap (MAX_BLOCKS,
        // MAX_CODEX_ROUNDS). Counters still increment so /status
        // reflects reality.
        const fastPathEligible =
            !force &&
            state.dirtySinceLastReview === false &&
            state.lastBaseline &&
            // Set when a passing review cleared prior findings but the
            // prior-free baseline couldn't be cached: the saved one isn't
            // what a fresh build produces, so only that build may decide.
            state.lastBaseline.fastPathEligible !== false &&
            // The cached verdict must have been reached under the same
            // review key (provider, effective config, review code, shell)
            // and acceptable extras. Without this, switching provider or
            // effort, or reloading the review code, on an otherwise-
            // unchanged tree would short-circuit NO_CHANGES from the old
            // terms instead of running a review.
            state.lastBaseline.reviewKey === reviewKey &&
            isPassing(state.lastResultStatus) &&
            extrasAccepted(state.lastBaseline, extrasHash, true)
        if (fastPathEligible) {
            // Commit/pull/rebase leave the tree clean but invalidate the
            // cached review, so HEAD must match the cached baseline.
            const headSha = await (deps.currentHeadSha ?? currentHeadSha)(
                context.repoRoot,
                deps.git
            )
            const cachedHead = state.lastBaseline?.headSha ?? null
            const headMatches =
                typeof headSha === "string" &&
                typeof cachedHead === "string" &&
                headSha === cachedHead
            const treeClean =
                headMatches &&
                (await (deps.isWorkingTreeClean ?? isWorkingTreeClean)(
                    context.repoRoot,
                    deps.git
                ))
            // With head-fallback on, a clean tree makes buildPayload review
            // the commit range, so the cached verdict must be for that same
            // range: a working-tree baseline (edits since discarded) or a
            // range whose upstream merge-base has since moved doesn't count.
            const baselineMatchesCleanTree =
                headMatches &&
                treeClean &&
                (config.payload?.fallbackToHead !== true ||
                    (state.lastBaseline.source === "head-fallback" &&
                        typeof state.lastBaseline.baseSha === "string" &&
                        (await (
                            deps.resolveFallbackBase ?? resolveFallbackBase
                        )(context.repoRoot, deps.git)) ===
                            state.lastBaseline.baseSha))
            if (baselineMatchesCleanTree) {
                log.info(
                    {
                        lastResultStatus: state.lastResultStatus,
                        lastChangeAt: state.lastChangeAt ?? 0,
                        headSha: short(headSha, 12),
                    },
                    "fast-path: no changes since last terminal success"
                )
                return {
                    httpStatus: 200,
                    body: envelope("NO_CHANGES", {
                        context: contextSummary(context),
                        // Re-use the cached baseline so the response
                        // still carries the headSha / hashes the
                        // caller may rely on.
                        baseline: {
                            ...(state.lastBaseline ?? {}),
                            // Keep these in lockstep with the new
                            // payload-built baselineSummary shape so
                            // /status + dashboard rendering don't
                            // choke on missing fields.
                            source:
                                state.lastBaseline?.source ?? "working-tree",
                            baseSha: state.lastBaseline?.baseSha ?? null,
                        },
                        state: stateSummary(state),
                    }),
                }
            }
            log.info(
                {
                    lastResultStatus: state.lastResultStatus,
                    headMatches,
                    treeClean,
                    baselineMatchesCleanTree,
                    headSha: short(headSha, 12),
                    cachedHead: short(cachedHead, 12),
                },
                "fast-path: deferred — HEAD moved, tree dirty, or baseline source differs"
            )
        }

        // Stop-hook-only pre-cap: if we've already issued maxBlocks worth of
        // decision:"block" instructions this loop, escalate before doing any
        // more work. Manual MCP calls bypass this cap because they don't
        // consume block budget by definition.
        //
        // Recovery exemption (v0.1.31): when the cached result is
        // `ISSUES` but priorFindings is empty (sanitize dropped them,
        // legacy idle-reset wiped them, downgrade, …), the
        // post-payload branch is designed to FALL THROUGH to a real
        // review without consuming the block budget. Returning
        // MAX_BLOCKS here would slam that escape hatch shut — a context
        // that already hit the cap on the empty-cache loop would never
        // recover. Skip the pre-cap in that exact case so the
        // fall-through can do its job.
        const needsEmptyCacheRecovery =
            state.lastResultStatus === "ISSUES" &&
            resanitizeCached(state.priorFindings, context.repoRoot).length === 0
        if (
            !force &&
            !needsEmptyCacheRecovery &&
            isStopHook(trigger) &&
            state.blockCount >= config.limits.maxBlocks
        ) {
            const notifyUser = computeNotifyUser(state, trigger)
            if (notifyUser) {
                saveContext(context.key, {
                    ...state,
                    escalateNotified: true,
                })
            }
            return {
                httpStatus: 200,
                body: envelope("ESCALATE", {
                    reason: `block cap (${config.limits.maxBlocks}) reached for this context`,
                    code: "MAX_BLOCKS",
                    notifyUser,
                    context: contextSummary(context),
                    state: stateSummary(state),
                }),
            }
        }

        let payload
        try {
            payload = await (deps.buildPayload ?? buildPayload)({
                git: deps.git,
                repoRoot: context.repoRoot,
                config,
                priorFindings: state.priorFindings,
            })
        } catch (err) {
            log.error(
                { err: err?.message, code: err?.code, stack: err?.stack },
                "payload build failed"
            )
            return {
                httpStatus: isGitTimeout(err) ? 503 : 500,
                body: errorToEscalate(err),
            }
        }
        log.info(
            {
                totalBytes: payload.totalBytes,
                nonBinaryFileCount: payload.nonBinaryFileCount,
                truncated: payload.truncated,
                modifiedCount: payload.files?.modified?.length ?? 0,
                untrackedCount: payload.files?.untracked?.length ?? 0,
                deletedCount: payload.files?.deleted?.length ?? 0,
                renamedCount: payload.files?.renamed?.length ?? 0,
                priorFindingContextCount:
                    payload.files?.priorFindingContext?.length ?? 0,
                headSha: short(payload.headSha, 12),
                promptHash: short(payload.promptHash, 16),
                progressHash: short(payload.progressHash, 16),
                source: payload.source ?? "working-tree",
                // baseSha is null for the working-tree path; keep that
                // null in the log instead of routing through short() so
                // the intent is explicit at the call site and the field
                // value is unambiguous to anyone grepping the log.
                baseSha: payload.baseSha ? short(payload.baseSha, 12) : null,
            },
            "payload built"
        )

        if (payload.empty || payload.nonBinaryFileCount === 0) {
            log.warn(
                {
                    empty: payload.empty,
                    nonBinaryFileCount: payload.nonBinaryFileCount,
                },
                "EMPTY_PAYLOAD — skipping reviewer"
            )
            return {
                httpStatus: 200,
                body: envelope("ESCALATE", {
                    reason: "payload empty or fully binary",
                    code: "EMPTY_PAYLOAD",
                    // Not a reviewer failure — nothing to tell the user
                    // about. Hook stays silent and the turn ends.
                    notifyUser: false,
                    context: contextSummary(context),
                    baseline: baselineSummary(payload, cacheKeys),
                    state: stateSummary(state),
                }),
            }
        }

        // Change detection: NO_CHANGES or NO_PROGRESS_WITH_OPEN_ISSUES short
        // circuits before we spawn codex. The check requires BOTH the disk-
        // state hash AND the review-policy hash to match — a project edit to
        // blockingSeverities or extraReviewerInstructions invalidates the
        // cache even when the file bytes have not changed. The commit range
        // must match too: a moved fallback base changes the reviewed diff
        // even where the hashed bytes and modes don't.
        const unchanged =
            !force &&
            state.lastBaseline &&
            state.lastBaseline.progressHash === payload.progressHash &&
            state.lastBaseline.reviewKey === reviewKey &&
            // Q8: findings and failures were shaped by the guidance they
            // ran under; only a pass carries over to a request without
            // extras.
            extrasAccepted(
                state.lastBaseline,
                extrasHash,
                isPassing(state.lastResultStatus)
            ) &&
            sameCommitRange(state.lastBaseline, payload) &&
            // Part of the tree (a submodule past the nesting limit, or one
            // git couldn't read) wasn't fingerprinted, so a matching hash
            // can't prove nothing changed there.
            payload.fingerprintComplete !== false

        log.info(
            {
                unchanged: Boolean(unchanged),
                lastResultStatus: state.lastResultStatus,
            },
            "cache decision"
        )

        if (unchanged) {
            if (
                state.lastResultStatus === "GOOD_TO_GO" ||
                state.lastResultStatus === "GOOD_TO_GO_WITH_NOTES"
            ) {
                log.info({}, "short-circuit: NO_CHANGES")
                return {
                    httpStatus: 200,
                    body: envelope("NO_CHANGES", {
                        context: contextSummary(context),
                        baseline: baselineSummary(payload, cacheKeys),
                        state: stateSummary(state),
                    }),
                }
            }
            if (state.lastResultStatus === "ISSUES") {
                // Same on-disk state as last review, blocking findings still open.
                // Re-sanitize the cached priors so legacy/corrupt state can't
                // leak unsafe paths back to callers. priorFindings is the
                // blocker subset by construction (Phase 3), so the same array
                // serves as both `findings` and `blockingFindings`.
                const cachedBlocking = resanitizeCached(
                    state.priorFindings,
                    context.repoRoot
                )
                // Defensive: if the cache says ISSUES but has nothing to
                // show (legacy idle-reset wiped priorFindings, state-file
                // downgrade, sanitize dropped every path), returning an
                // empty NO_PROGRESS_WITH_OPEN_ISSUES would tell Claude
                // "issues remain" with no findings to fix — blockCount
                // would climb to MAX_BLOCKS without progress. Fall
                // through to a real review instead, and DO NOT consume
                // the block budget.
                if (cachedBlocking.length === 0) {
                    log.warn(
                        {
                            priorFindingsLen: Array.isArray(state.priorFindings)
                                ? state.priorFindings.length
                                : 0,
                        },
                        "cache says ISSUES but priorFindings is empty after sanitize; falling through to a real review"
                    )
                } else {
                    let nextState = state
                    if (isStopHook(trigger)) {
                        nextState = saveContext(context.key, {
                            ...state,
                            blockCount: state.blockCount + 1,
                            lastReviewedAt: now(),
                        })
                    }
                    log.info(
                        { cachedBlockingCount: cachedBlocking.length },
                        "short-circuit: NO_PROGRESS_WITH_OPEN_ISSUES"
                    )
                    return {
                        httpStatus: 200,
                        body: {
                            status: "NO_PROGRESS_WITH_OPEN_ISSUES",
                            findings: cachedBlocking,
                            blockingFindings: cachedBlocking,
                            droppedFindings: [],
                            reason: "No on-disk progress on flagged files since the last review.",
                            context: contextSummary(context),
                            baseline: baselineSummary(payload, cacheKeys),
                            state: stateSummary(nextState),
                        },
                    }
                }
            }
            if (state.lastResultStatus === "ESCALATE") {
                // The last Codex run failed (schema error, timeout, etc.). The
                // user hasn't edited anything; spawning Codex again with the same
                // prompt isn't going to help and would burn codexRounds for free.
                // Return the cached ESCALATE; stop_hook still consumes blockCount
                // so the loop eventually exits hard.
                const notifyUser = computeNotifyUser(state, trigger)
                let nextState = state
                if (isStopHook(trigger) || notifyUser) {
                    nextState = saveContext(context.key, {
                        ...state,
                        blockCount: isStopHook(trigger)
                            ? state.blockCount + 1
                            : state.blockCount,
                        lastReviewedAt: now(),
                        escalateNotified:
                            notifyUser || state.escalateNotified === true,
                    })
                }
                log.warn(
                    {
                        lastEscalateReason: state.lastEscalateReason,
                        notifyUser,
                    },
                    "short-circuit: CODEX_ERROR_CACHED"
                )
                return {
                    httpStatus: 200,
                    body: envelope("ESCALATE", {
                        reason:
                            state.lastEscalateReason ??
                            "previous reviewer run failed and the on-disk state has not changed",
                        // code stays CODEX_ERROR_CACHED for back-compat
                        // with hook + MCP clients that key on this symbol.
                        code: "CODEX_ERROR_CACHED",
                        notifyUser,
                        context: contextSummary(context),
                        baseline: baselineSummary(payload, cacheKeys),
                        state: stateSummary(nextState),
                    }),
                }
            }
        }

        // Cap check on reviewer rounds before spawning. The counter
        // increments before the spawn so a misbehaving reviewer can't
        // burn extra rounds via retries. (Internal state/config field
        // names keep the historic "codex" prefix for back-compat.)
        if (!force && state.codexRounds >= config.limits.maxCodexRounds) {
            const notifyUser = computeNotifyUser(state, trigger)
            if (notifyUser) {
                saveContext(context.key, {
                    ...state,
                    escalateNotified: true,
                })
            }
            log.warn(
                {
                    rounds: state.codexRounds,
                    cap: config.limits.maxCodexRounds,
                    notifyUser,
                },
                "reviewer round cap reached — refusing to spawn"
            )
            return {
                httpStatus: 200,
                body: envelope("ESCALATE", {
                    reason: `reviewer round cap (${config.limits.maxCodexRounds}) reached for this context`,
                    // code stays MAX_CODEX_ROUNDS for back-compat with
                    // hook + MCP clients that key on this symbol.
                    code: "MAX_CODEX_ROUNDS",
                    notifyUser,
                    context: contextSummary(context),
                    state: stateSummary(state),
                }),
            }
        }

        const priorFreePayload = await buildPriorFreePayload({
            build: deps.buildPayload ?? buildPayload,
            repoRoot: context.repoRoot,
            config,
            payload,
            git: deps.git,
            log,
        })

        // Build the wrapped prompt (system preamble + delimiters + payload +
        // optional prior findings + optional extras). All of Codex's view of
        // the world goes through this single function.
        //
        // The EXTRA_INSTRUCTIONS section gets the project-config directive
        // (config.extraReviewerInstructions) AND the caller-supplied
        // body.extra_instructions, in that order, separated by a blank line.
        // Both are optional; combineExtras returns null when neither is set.
        const callerExtras =
            typeof body?.extra_instructions === "string"
                ? body.extra_instructions
                : null
        const extraInstructions = combineExtras(
            config.extraReviewerInstructions,
            callerExtras
        )
        const wrappedPrompt = wrapPrompt({
            payloadText: payload.promptText,
            priorFindings: state.priorFindings,
            extraInstructions,
            exclusions: state.exclusions ?? [],
            omittedFiles: payload.omittedFiles ?? [],
            diffRef: payload.diffRef,
            reviewRules: reviewRules?.text ?? null,
        })

        // Pick the reviewer adapter (codex or claude). The picker maps
        // config.reviewer.provider → the runAndParse/buildArgs pair so the
        // rest of this function is provider-agnostic.
        let reviewerAdapter
        try {
            reviewerAdapter = (deps.pickReviewer ?? pickReviewer)(
                config,
                providerOverride
            )
        } catch (err) {
            log.error(
                { err: err?.message, configReviewer: config.reviewer ?? null },
                "reviewer provider misconfigured"
            )
            return { httpStatus: 500, body: errorToEscalate(err) }
        }
        const providerName = reviewerAdapter.name

        // Log the exact argv we're about to spawn. The argv is reproducible
        // by hand from this single log line — gold for debugging auth /
        // quota / model issues with whichever reviewer is in use.
        try {
            const previewArgs = reviewerAdapter.buildArgs({
                repoRoot: context.repoRoot,
                config,
            })
            const pcfg = providerCfg(providerName, config)
            log.info(
                {
                    provider: providerName,
                    binary: reviewerAdapter.binary,
                    model: pcfg?.model,
                    effort: pcfg?.effort ?? pcfg?.reasoningEffort ?? null,
                    argv: [reviewerAdapter.binary, ...previewArgs],
                    promptBytes: Buffer.byteLength(wrappedPrompt, "utf8"),
                    hasPriorFindings:
                        Array.isArray(state.priorFindings) &&
                        state.priorFindings.length > 0,
                    hasExtraInstructions: Boolean(extraInstructions),
                },
                "spawning reviewer"
            )
        } catch (err) {
            log.warn(
                { err: err?.message, provider: providerName },
                "failed to log reviewer argv (continuing)"
            )
        }

        let codexResult
        try {
            // deps.runAndParse is a test-only override. When set, it BYPASSES
            // the picker — the configured provider is ignored. Tests rely on
            // this to stub the subprocess without spinning up a real adapter.
            // Production never sets it; deps.pickReviewer is the supported
            // injection point for swapping the adapter itself.
            codexResult = await (
                deps.runAndParse ?? reviewerAdapter.runAndParse
            )({
                repoRoot: context.repoRoot,
                prompt: wrappedPrompt,
                config,
                schema,
                // The shell's spawnTool resolves the binary by tool name
                // from the config pinned at admission; tests inject a
                // spawn of their own.
                spawn:
                    deps.spawn ??
                    (deps.spawnTool
                        ? (_binary, args, opts) =>
                              deps.spawnTool(providerName, args, {
                                  ...opts,
                                  config: pinnedConfig,
                              })
                        : undefined),
            })
        } catch (err) {
            log.error(
                {
                    err: err?.message,
                    stack: err?.stack,
                    provider: providerName,
                },
                "reviewer spawn threw"
            )
            return { httpStatus: 502, body: errorToEscalate(err) }
        }

        {
            const raw = codexResult.raw ?? {}
            log.info(
                {
                    provider: providerName,
                    exitCode: raw.exitCode,
                    signal: raw.signal ?? null,
                    durationMs: raw.durationMs,
                    timedOut: Boolean(raw.timedOut),
                    oversize: Boolean(raw.oversize),
                    stdoutBytes: Buffer.byteLength(raw.rawStdout ?? "", "utf8"),
                    stderrBytes: Buffer.byteLength(raw.rawStderr ?? "", "utf8"),
                    resultStatus: codexResult.status,
                    reason: codexResult.reason ?? null,
                    // True when parseClaudeOutput had to extract the JSON
                    // from a prose-wrapped reply. Audit signal — if we see
                    // this often, tighten the directive or switch to a
                    // full --system-prompt replace.
                    salvaged: Boolean(codexResult.salvaged),
                },
                "reviewer finished"
            )
            // Soft-fail audit signal: Claude's `-p` mode commonly exits
            // non-zero even when it returned a valid envelope; the adapter
            // tolerates that and reports the parsed review. Surface a
            // warn-level line so a non-zero exit + non-ESCALATE result is
            // visible in the log instead of being silently swallowed.
            if (
                codexResult.status !== "ESCALATE" &&
                typeof raw.exitCode === "number" &&
                raw.exitCode !== 0
            ) {
                log.warn(
                    {
                        provider: providerName,
                        exitCode: raw.exitCode,
                        resultStatus: codexResult.status,
                    },
                    "reviewer exited non-zero but envelope was valid; trusting envelope"
                )
            }
            // When the reviewer failed, surface the stderr tail so the
            // actual cause (auth error, quota, network) lands in the
            // pipeline log without requiring a dive into the archive.
            if (
                codexResult.status === "ESCALATE" ||
                (typeof raw.exitCode === "number" && raw.exitCode !== 0)
            ) {
                log.warn(
                    {
                        provider: providerName,
                        stderrTail: tailBytes(raw.rawStderr ?? ""),
                        stdoutTail: tailBytes(raw.rawStdout ?? "", 400),
                        schemaError: codexResult.schemaError ?? null,
                    },
                    "reviewer stderr/stdout tail"
                )
            }
        }

        if (codexResult.status === "ESCALATE") {
            // Auth-class transient detection. When the reason matches a
            // known credential-style failure (usage limit, missing API
            // key, login expired, rate limit, quota), we DELIBERATELY
            // skip saving the cached-ESCALATE baseline — the failure
            // is almost certainly going to vanish once the user fixes
            // the credential, and we don't want a stale CODEX_ERROR_CACHED
            // to mask the recovered reviewer on the next Stop. We still
            // set escalateNotified so the loop doesn't pester Claude
            // again until a non-ESCALATE review clears it.
            const transientAuth = isTransientAuthError(
                codexResult.reason,
                codexResult.raw?.rawStderr ?? ""
            )
            const notifyUser = computeNotifyUser(state, trigger)
            const saveFields = transientAuth
                ? {
                      ...state,
                      codexRounds: state.codexRounds + 1,
                      attemptsSincePass: nextAttempt(state),
                      lastReviewedAt: now(),
                      escalateNotified:
                          notifyUser || state.escalateNotified === true,
                      // Leave lastBaseline / lastResultStatus / lastEscalateReason
                      // UNCHANGED so the cache short-circuit does not fire on the
                      // next Stop — let the reviewer re-spawn after the user
                      // refreshes credentials.
                  }
                : {
                      ...state,
                      codexRounds: state.codexRounds + 1,
                      attemptsSincePass: nextAttempt(state),
                      lastBaseline: baselineSummary(payload, cacheKeys),
                      lastReviewedAt: now(),
                      lastResultStatus: "ESCALATE",
                      lastEscalateReason: codexResult.reason,
                      escalateNotified:
                          notifyUser || state.escalateNotified === true,
                  }
            const nextState = saveContext(context.key, saveFields)
            if (transientAuth) {
                log.warn(
                    {
                        reason: codexResult.reason,
                        notifyUser,
                    },
                    "reviewer failed with transient-auth reason — cache bypassed; next Stop will re-spawn"
                )
            }
            safeArchive(archive, {
                context,
                payload,
                codexRaw: {
                    ...codexResult.raw,
                    provider: providerName,
                    model: providerCfg(providerName, config)?.model ?? null,
                },
                result: {
                    status: "ESCALATE",
                    findings: [],
                    blockingFindings: [],
                    droppedFindings: [],
                    reason: codexResult.reason,
                    schemaError: codexResult.schemaError ?? null,
                },
                state: nextState,
                round: nextState.codexRounds,
                attempt: nextState.attemptsSincePass,
                blockCount: nextState.blockCount,
                trigger,
                priorFindingsFedIn: state.priorFindings,
            })
            return {
                httpStatus: 200,
                body: envelope("ESCALATE", {
                    reason: codexResult.reason,
                    // code stays CODEX_ERROR for back-compat with hook
                    // + MCP clients that key on this symbol.
                    code: "CODEX_ERROR",
                    notifyUser,
                    transientAuth,
                    context: contextSummary(context),
                    baseline: baselineSummary(payload, cacheKeys),
                    codex: codexSummary(codexResult, providerName),
                    state: stateSummary(nextState),
                }),
            }
        }

        // Codex returned a schema-valid result. Two post-processing passes:
        //   1) Drop findings that reference files outside the payload. Codex's
        //      sandbox lets it read additional files for context, but it may
        //      not raise issues against unchanged code. Out-of-payload findings
        //      are recorded as droppedFindings for visibility and discarded.
        //   2) Compute blockingFindings from the remaining set using
        //      config.blockingSeverities (the project-config-merged value when
        //      Phase 5 lands).
        const { kept: keptAll, dropped } = filterPayloadFindings(
            codexResult.findings,
            payload,
            context.repoRoot
        )
        // Server-side guarantee for user exclusions (v1.1.3): the
        // `state.exclusions` snapshot was captured before the reviewer
        // ran; a long review gives the user time to add/remove
        // exclusions from the dashboard mid-flight. Re-read the LIVE
        // list from the store now so kept/blockingFindings/status,
        // the archive entry, and the HTTP response all reflect what
        // the user has decided NOW — not what they thought 3 minutes
        // ago. The `saveContext` wrapper applies the same fresh list
        // to the persisted nextState below.
        const liveExclusions = activeExclusions(
            store.peek?.(context.key)?.exclusions ?? state.exclusions ?? [],
            now()
        )
        const kept = filterByExclusions(keptAll, liveExclusions)
        const blockingFindings = computeBlocking(
            kept,
            config.blockingSeverities
        )
        const status = derivePublicStatus({ kept, blocking: blockingFindings })

        const isTerminal =
            status === "GOOD_TO_GO" || status === "GOOD_TO_GO_WITH_NOTES"

        // Prior findings shape the payload (forced context blocks,
        // ignorePaths/maxFiles bypass, progressHash), and a terminal
        // success clears them — so the next request builds WITHOUT them
        // and could never match a baseline hashed WITH them, re-reviewing
        // an unchanged tree. Cache the prior-free build instead — but only
        // if it shows nothing the reviewer didn't see. Dropping the priors
        // frees payload budget (an ignored flagged file no longer forced
        // in), which can expose a file the reviewed prompt omitted, and the
        // tree may have changed between the two builds; caching either
        // would mark unseen changes reviewed.
        // The reviewed baseline is kept instead, flagged so the clean-tree
        // fast path can't serve it either: it isn't what the next request
        // builds, so only a fresh payload build may decide.
        const priorsCleared =
            isTerminal && (payload.priorFindingPaths?.length ?? 0) > 0
        const cachePriorFree =
            priorsCleared &&
            priorFreePayload !== null &&
            showsNothingUnreviewed(priorFreePayload, payload)
        if (priorsCleared && !cachePriorFree) {
            log.info(
                { priorFreeBuilt: priorFreePayload !== null },
                "prior-free baseline unusable; keeping the reviewed baseline"
            )
        }
        const lastBaseline = cachePriorFree
            ? baselineSummary(priorFreePayload, cacheKeys)
            : {
                  ...baselineSummary(payload, cacheKeys),
                  ...(priorsCleared ? { fastPathEligible: false } : {}),
              }

        const nextState = {
            ...state,
            codexRounds: state.codexRounds + 1,
            attemptsSincePass: nextAttempt(state),
            lastBaseline,
            lastReviewedAt: now(),
            lastEscalateReason: null,
            lastResultStatus: status,
            // priorFindings tracks ONLY blockers across rounds — Codex's next
            // job is to verify each one is resolved, not to chase nits.
            // blockingFindings was already derived from `kept`, which
            // was filtered with `liveExclusions` (read fresh from the
            // store via peek). Filtering AGAIN here with the stale
            // `state.exclusions` snapshot would harm the
            // "remove mid-run" path — it'd drop blockers the live
            // filter correctly let back through, leaving the saved
            // cache empty while the response still reports ISSUES.
            // saveContext also defensively re-filters priorFindings
            // against peek()ed exclusions, so the no-op assignment
            // here is safe and correct.
            priorFindings: status === "ISSUES" ? blockingFindings : [],
            // blockCount is consumed only by Stop-hook ISSUES results.
            blockCount:
                isStopHook(trigger) && status === "ISSUES"
                    ? state.blockCount + 1
                    : isTerminal
                      ? 0
                      : state.blockCount,
            // Clear the change-notification flag only on terminal SUCCESS
            // (GOOD_TO_GO / GOOD_TO_GO_WITH_NOTES). ISSUES keeps it true —
            // there's work to do, and the next /review must run when
            // edits land. ESCALATE handled in its own branch above.
            dirtySinceLastReview: isTerminal
                ? false
                : (state.dirtySinceLastReview ?? true),
            // Any non-ESCALATE result means the reviewer ran end-to-end
            // successfully — even ISSUES is a successful run that just
            // happened to find blockers. Reset the notification gate
            // so a fresh ESCALATE down the line will tell the user
            // again.
            escalateNotified: false,
        }

        // Capture this round's counters BEFORE the terminal reset zeroes them,
        // so the archive records "round N / blockCount M" of the actual work
        // even when the loop just ended.
        const archivedRound = nextState.codexRounds
        const archivedAttempt = nextState.attemptsSincePass
        const archivedBlockCount = nextState.blockCount

        if (isTerminal) {
            // Both terminal statuses end the loop — counters go to zero, the
            // prior-findings cache is dropped.
            nextState.codexRounds = 0
            nextState.attemptsSincePass = 0
            nextState.blockCount = 0
            nextState.priorFindings = []
        }

        const saved = saveContext(context.key, nextState)

        log.info(
            {
                status,
                findingsCount: kept.length,
                blockingCount: blockingFindings.length,
                droppedCount: dropped.length,
                round: archivedRound,
                blockCount: archivedBlockCount,
                isTerminal,
            },
            "review result"
        )

        safeArchive(archive, {
            context,
            payload,
            codexRaw: {
                ...codexResult.raw,
                provider: providerName,
                model: providerCfg(providerName, config)?.model ?? null,
            },
            result: {
                status,
                findings: kept,
                blockingFindings,
                droppedFindings: dropped,
            },
            state: saved,
            round: archivedRound,
            attempt: archivedAttempt,
            blockCount: archivedBlockCount,
            trigger,
            priorFindingsFedIn: state.priorFindings,
        })

        return {
            httpStatus: 200,
            body: {
                status,
                findings: kept,
                blockingFindings,
                droppedFindings: dropped,
                context: contextSummary(context),
                baseline: baselineSummary(payload, cacheKeys),
                codex: codexSummary(codexResult, providerName),
                state: stateSummary(saved),
            },
        }
    })().catch((err) => {
        // A git command that hit limits.gitTimeoutSeconds is transient:
        // every git call runs before the reviewer and before any state
        // write, so the request fails with nothing cached or written and
        // the next one retries.
        if (!isGitTimeout(err)) throw err
        log.warn({ err: err.message }, "git timed out")
        return { httpStatus: 503, body: errorToEscalate(err) }
    }) // end of pipelinePromise IIFE

    inflight.set(inflightKey, pipelinePromise)
    // Become the new tail of this context's serialization chain so the
    // next non-attaching request queues behind us.
    contextChains.set(context.key, pipelinePromise)
    // Register observability metadata for the dashboard / GET /inflight.
    inflightMeta.set(inflightKey, {
        contextKey: context.key,
        repo: context.repo,
        branch: context.branch,
        provider: effectiveProvider,
        force,
        startedAt: now(),
    })
    // Clear the result-sharing slot once the pipeline settles, whether it
    // resolved or threw — not when this request answers, which a deadline
    // can make earlier. A future identical request starts a fresh one.
    const forget = () => {
        if (inflight.get(inflightKey) === pipelinePromise) {
            inflight.delete(inflightKey)
            inflightMeta.delete(inflightKey)
        }
        // Only clear the chain tail if we're still it — a later request
        // may have already chained behind us and become the new tail.
        if (contextChains.get(context.key) === pipelinePromise) {
            contextChains.delete(context.key)
        }
    }
    pipelinePromise.then(forget, forget)
    if (deadline === null) return pipelinePromise
    const outcome = await raceDeadline(pipelinePromise, deadline, now)
    if (outcome !== TIMED_OUT) return outcome
    if (!started && !(joinCounts.get(pipelinePromise) > 0)) {
        // Still queued behind another review of this context, and nobody
        // else waits on this one: leave the queue and never run. The next
        // Stop hook asks again, usually finding that review's result.
        abandoned = true
        if (inflight.get(inflightKey) === pipelinePromise) {
            inflight.delete(inflightKey)
            inflightMeta.delete(inflightKey)
        }
        log.info({}, "deadline passed while queued — abandoned")
        return deadlineExceeded(
            "queued behind another review of this context until the deadline"
        )
    }
    // The review has started: it finishes with its configured timeout and
    // caches its result; the shell keeps this request admitted until then.
    log.info({}, "deadline passed while reviewing — answering early")
    return {
        ...deadlineExceeded(
            "the review is still running; its result will be cached"
        ),
        background: pipelinePromise,
    }
}

// POST /review. `getOptions(request)` is read per request ({ config,
// store, archive, logger, deps, metrics, schema }); `request` is what the
// shell's admission pinned (its `config`).
export const createReviewHandler =
    (getOptions) => async (req, res, request) => {
        const {
            config,
            store,
            archive = null,
            logger = noopLogger,
            deps,
            metrics = null,
            schema = null,
            rules = null,
            versions = {},
        } = getOptions(request)
        const deadline = request?.deadline ?? null
        const runOne = (body) =>
            handleReview({
                body,
                config,
                store,
                archive,
                logger,
                deps,
                schema,
                rules,
                ...versions,
                deadline,
                requestId: req.requestId ?? null,
            })
        // Each review answers by the deadline on its own, so a Stop hook's
        // folders that finished are combined even when one didn't.
        const timedOne = (body) => onTime(runOne(body), deadline)
        const result = isStopHook(req.body?.trigger)
            ? await reviewSessionFolders({
                  body: req.body,
                  runOne: timedOne,
                  config,
                  store,
                  deps,
                  metrics,
                  deadline,
              })
            : await timedOne(req.body)
        if (metrics && !result.metricsRecorded) metrics.record(result.body)
        res.status(result.httpStatus).json(result.body)
        // Answered at the deadline with work still running: this request
        // stays admitted (the shell releases it when we return) until all
        // of it, including a review it started, is done.
        await settleBackground(result.background)
    }

// The deadline covers everything before the pipeline too (context
// resolution runs git): answer on time, and let the work finish.
const onTime = async (work, deadline) => {
    if (deadline === null) return work
    const outcome = await raceDeadline(
        Promise.resolve(work),
        deadline,
        Date.now
    )
    return outcome === TIMED_OUT
        ? {
              ...deadlineExceeded(
                  "the request was still being prepared at its deadline"
              ),
              background: work,
          }
        : outcome
}

// A Stop hook reviews the session's folder and every folder linked to it
// (linked.js), in parallel, and answers once for all of them. With no
// links it's exactly the single review.
export const reviewSessionFolders = async ({
    body,
    runOne,
    config,
    store,
    deps = {},
    metrics = null,
    deadline = null,
    now = Date.now,
}) => {
    let primary
    try {
        primary = await onTime(
            (deps.resolveContext ?? resolveContext)({
                cwd: body?.cwd,
                allowedRoots: config.allowedRoots,
                git: deps.git,
            }),
            deadline
        )
    } catch {
        primary = null
    }
    // Not resolved in time: answer now, and keep the request pinned until
    // that git call ends (its background), rather than start another.
    if (primary?.body) return primary
    // Unresolvable: the review reports why.
    if (!primary?.key) return runOne(body)
    const links = linksOf({ store, key: primary.key, now })
    if (links.length === 0) return runOne(body)
    const startedAt = now()
    const { answered, done } = runFolders({
        tasks: [
            () => runOne(body),
            ...links.map(
                (link) => () => runOne({ ...body, cwd: link.repoRoot })
            ),
        ],
        deadline,
        notStarted: () =>
            deadlineExceeded(
                "not started before the deadline: other folders' reviews were still running"
            ),
        failed: (err) => ({
            httpStatus: 500,
            body: envelope("ESCALATE", {
                reason: `review failed: ${err?.message ?? String(err)}`,
                code: "REVIEW_FAILED",
                notifyUser: false,
            }),
        }),
        settle: (answer) => settleBackground(answer?.background),
    })
    const results = await answered
    settleLinks({
        store,
        key: primary.key,
        results: links.map((link, i) => ({ link, result: results[i + 1] })),
        startedAt,
    })
    if (metrics) for (const r of results) metrics.record(r.body)
    const combined = combineResults([
        { primary: true, ...primary, result: results[0] },
        ...links.map((link, i) => ({ ...link, result: results[i + 1] })),
    ])
    // The request stays admitted until every folder's review is done.
    return { ...combined, metricsRecorded: true, background: done }
}

// Waits for work left running after a deadline answer: a pipeline, or a
// whole handleReview whose own result may carry a pipeline in turn.
const settleBackground = async (background) => {
    const settled = await background?.catch(() => null)
    if (settled?.background) await settleBackground(settled.background)
}
