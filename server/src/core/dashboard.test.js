/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

import { jest } from "@jest/globals"
import {
    renderDashboard,
    createDashboardPageHandler,
    escapeHtml,
    formatTimeLeft,
    __test__,
    DASHBOARD_API,
    reloadStamp,
    renderReloadPanel,
    renderVersions,
} from "./dashboard.js"
import { exclusionExpiresAt } from "./review/review.js"

const {
    fmtMs,
    fmtUptime,
    fmtElapsed,
    renderChart,
    renderRequestPie,
    renderInFlight,
    renderSuccessRow,
    renderFailureRow,
} = __test__

const baseConfig = () => ({
    version: "0.1.3",
    port: 7777,
    bind: "127.0.0.1",
    provider: "gemini",
    model: "gemini-4-hydrogen",
    effortOrMode: "high",
    reviewerTimeoutSeconds: 600,
    hookFetchTimeoutSeconds: null,
    maxCodexRounds: 5,
    maxBlocks: 6,
    allowedRootsCount: 1,
    blockingSeverities: ["blocker", "major"],
})

const goodRecord = (over = {}) => ({
    ts: "2026-05-22T18:00:00.000Z",
    mtimeMs: 1779000000000,
    context: "review:main",
    repo: "review",
    branch: "main",
    status: "GOOD_TO_GO",
    durationMs: 7400,
    findingsCount: 0,
    blockingCount: 0,
    droppedCount: 0,
    reason: null,
    code: null,
    provider: "gemini",
    model: "auto",
    round: 1,
    blockCount: 0,
    trigger: "stop_hook",
    findings: [],
    failureDetail: null,
    file: "review:main/x.json",
    ...over,
})

const issuesRecord = (over = {}) =>
    goodRecord({
        status: "ISSUES",
        findingsCount: 1,
        blockingCount: 1,
        findings: [
            {
                file: "src/a.js",
                line: 42,
                severity: "blocker",
                category: "bug",
                message: "subtracts instead of adds",
                suggestion: "return a + b",
            },
        ],
        ...over,
    })

const escalateRecord = (over = {}) =>
    goodRecord({
        status: "ESCALATE",
        durationMs: 800,
        findingsCount: 0,
        reason: "gemini exited with code 41",
        code: "CODEX_ERROR",
        failureDetail: {
            exitCode: 41,
            stderrTail: "GEMINI_API_KEY is not set",
            stdoutTail: "",
            schemaError: null,
            argv: ["gemini", "-p", "--bare"],
        },
        ...over,
    })

describe("escapeHtml", () => {
    test("escapes the OWASP-relevant characters", () => {
        expect(escapeHtml(`<script>"x"&y</script>`)).toBe(
            "&lt;script&gt;&quot;x&quot;&amp;y&lt;/script&gt;"
        )
        expect(escapeHtml("don't")).toBe("don&#39;t")
        expect(escapeHtml("`code`")).toBe("&#96;code&#96;")
    })
    test("returns empty string for null/undefined", () => {
        expect(escapeHtml(null)).toBe("")
        expect(escapeHtml(undefined)).toBe("")
    })
    test("coerces non-strings", () => {
        expect(escapeHtml(42)).toBe("42")
        expect(escapeHtml(true)).toBe("true")
    })
})

describe("formatters", () => {
    test("fmtMs renders ms/s/m bands", () => {
        expect(fmtMs(123)).toBe("123 ms")
        expect(fmtMs(1500)).toBe("1.5s")
        expect(fmtMs(90_000)).toMatch(/^1m 30s$/)
        expect(fmtMs(NaN)).toBe("—")
        expect(fmtMs("bad")).toBe("—")
    })
    test("fmtUptime renders d/h/m/s", () => {
        expect(fmtUptime(45)).toBe("45s")
        expect(fmtUptime(125)).toBe("2m 5s")
        expect(fmtUptime(3725)).toBe("1h 2m 5s")
        expect(fmtUptime(90_061)).toBe("1d 1h 1m 1s")
        expect(fmtUptime(-1)).toBe("—")
    })
})

describe("renderDashboard", () => {
    test("emits a valid doctype + html shell with version in the header", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            uptimeSeconds: 120,
            startedAt: "2026-05-22T17:58:00.000Z",
            records: [],
        })
        expect(html).toMatch(/^<!doctype html>/)
        expect(html).toContain("<html")
        expect(html).toContain("<title>review-orchestrator</title>")
        expect(html).toContain("v0.1.3")
        expect(html).toContain("provider")
        // No external assets — CSS lives inline.
        expect(html).not.toMatch(/href="https?:/)
        expect(html).not.toMatch(/src="https?:/)
    })

    test("renders all records in reviews; failures also appear in the Failed quick-view", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [issuesRecord(), goodRecord(), escalateRecord()],
        })
        // Reviews section now includes EVERY record (success + failed).
        expect(html).toContain("reviews · 3")
        expect(html).toContain("failed · 1")
        expect(html).toContain("ISSUES")
        expect(html).toContain("GOOD_TO_GO")
        expect(html).toContain("CODEX_ERROR")
        expect(html).toContain("gemini exited with code 41")
    })

    test("charts section includes the good-to-go attempts pie (v1.1.14)", () => {
        const html = renderDashboard({
            version: "1.1.14",
            config: baseConfig(),
            records: [
                goodRecord({ round: 1 }),
                goodRecord({ round: 2 }),
                issuesRecord(),
            ],
        })
        expect(html).toContain("good-to-go attempts")
        expect(html).toContain("2 clean passes of 3 reviews · 1 with issues")
        expect(html).toContain("1st attempt")
        expect(html).toContain("2nd attempt")
    })

    test("empty state shows placeholders for both sections", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [],
        })
        expect(html).toContain("no reviews recorded yet")
        expect(html).toContain("no failed reviews recorded yet")
        expect(html).toContain("no reviews yet")
    })

    test("HTML-escapes finding messages (XSS guard)", () => {
        const hostile = issuesRecord({
            findings: [
                {
                    file: "<img src=x onerror=alert(1)>",
                    line: 1,
                    severity: "blocker",
                    category: "bug",
                    message: "<script>alert('x')</script>",
                    suggestion: "</textarea><script>steal()</script>",
                },
            ],
        })
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [hostile],
        })
        // No raw <script> tag from finding content can reach the DOM —
        // both the literal tag and the bare-attribute injection vector
        // are escaped to entities.
        expect(html).not.toMatch(/<script>alert/)
        // The attribute-injection text "<img ... onerror=..." would only
        // be dangerous as an unescaped HTML tag. We assert the opening
        // angle bracket is escaped — the literal text "onerror=alert"
        // appears in the output (inside escaped content) but cannot
        // execute because the surrounding < and > are entities.
        expect(html).not.toMatch(/<img src=x onerror/)
        // Escaped versions present.
        expect(html).toContain("&lt;script&gt;alert")
        expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;")
    })

    test("escalate row exposes argv and stderr tail when expanded", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [escalateRecord()],
        })
        expect(html).toContain("GEMINI_API_KEY is not set")
        expect(html).toContain("gemini -p --bare")
    })

    test("chart returns an empty placeholder svg when there are no records", () => {
        const svg = renderChart([])
        expect(svg).toContain("<svg")
        expect(svg).toContain("no reviews yet")
    })

    test("chart renders one bar per record, ESCALATE colored red", () => {
        const records = [goodRecord(), escalateRecord(), issuesRecord()]
        const svg = renderChart(records)
        const barCount = (svg.match(/<rect /g) ?? []).length
        expect(barCount).toBe(3)
        // ESCALATE color (#ef4444) must be present.
        expect(svg).toContain("#ef4444")
        // First/last tooltip-style title attributes present (one per bar).
        expect((svg.match(/<title>/g) ?? []).length).toBe(3)
    })

    test("config panel surfaces every documented row", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [],
        })
        for (const key of [
            "provider",
            "model",
            "effort / mode",
            "reviewer timeout",
            "hook fetch timeout",
            "max rounds",
            "max blocks",
            "blocking severities",
            "allowed roots",
            "port / bind",
        ]) {
            expect(html).toContain(key)
        }
    })

    test("max rounds cell carries +/- stepper buttons (v1.1.8)", () => {
        const html = renderDashboard({
            version: "1.1.8",
            config: baseConfig(),
            records: [],
        })
        expect(html).toMatch(/data-config-key="max-rounds"/)
        expect(html).toMatch(/id="max-rounds-dec"/)
        expect(html).toMatch(/id="max-rounds-inc"/)
        expect(html).toMatch(/data-max-rounds-value[^>]*>5</)
    })

    test("max blocks cell carries +/- stepper buttons (v1.1.19)", () => {
        const html = renderDashboard({
            version: "1.1.19",
            config: baseConfig(),
            records: [],
        })
        expect(html).toMatch(/data-config-key="max-blocks"/)
        expect(html).toMatch(/id="max-blocks-dec"/)
        expect(html).toMatch(/id="max-blocks-inc"/)
        expect(html).toMatch(/data-max-blocks-value[^>]*>6</)
    })

    test("blocking severities cell carries a cumulative-prefix dropdown (v1.1.13)", () => {
        const html = renderDashboard({
            version: "1.1.13",
            config: baseConfig(),
            records: [],
        })
        expect(html).toMatch(/data-config-key="blocking-severities"/)
        expect(html).toMatch(/id="blocking-severities-select"/)
        // A "none" option (empty []) plus cumulative prefixes, with the
        // current value pre-selected.
        expect(html).toMatch(/<option value="">none<\/option>/)
        expect(html).toMatch(/<option value="blocker">blocker<\/option>/)
        expect(html).toMatch(
            /<option value="blocker,major" selected>blocker \+ major<\/option>/
        )
        expect(html).toMatch(
            /<option value="blocker,major,minor,nit">blocker \+ major \+ minor \+ nit<\/option>/
        )
    })

    test("blocking severities dropdown pre-selects 'none' for an empty policy", () => {
        const html = renderDashboard({
            version: "1.1.13",
            config: { ...baseConfig(), blockingSeverities: [] },
            records: [],
        })
        expect(html).toMatch(/<option value="" selected>none<\/option>/)
        expect(html).not.toMatch(/<option value="blocker" selected>/)
    })

    test("blocking severities dropdown adds a selected 'custom' option for a non-prefix policy", () => {
        const html = renderDashboard({
            version: "1.1.13",
            config: {
                ...baseConfig(),
                blockingSeverities: ["blocker", "minor"],
            },
            records: [],
        })
        expect(html).toMatch(
            /<option value="blocker,minor" selected>blocker \+ minor \(custom\)<\/option>/
        )
        // None of the canned prefixes are selected.
        expect(html).not.toMatch(/<option value="blocker" selected>/)
        expect(html).not.toMatch(/<option value="" selected>/)
    })

    test("hook fetch timeout shows 'auto' when config value is null", () => {
        const html = renderDashboard({
            version: "0.1.3",
            config: baseConfig(),
            records: [],
        })
        expect(html).toMatch(/hook fetch timeout<\/dt><dd[^>]*>auto/)
    })

    test("successful row with findings renders each as a <li> with severity badge", () => {
        const html = renderSuccessRow(issuesRecord())
        expect(html).toContain("<li>")
        expect(html).toContain("blocker")
        expect(html).toContain("src/a.js:42")
    })

    test("successful row with no findings renders a 'clean review' note", () => {
        const html = renderSuccessRow(goodRecord())
        expect(html).toContain("no findings — clean review")
    })

    test("ESCALATE row in the main list shows the full failure detail inline (v1.1.18)", () => {
        const r = escalateRecord({
            reason: "codex exited with code 1",
            failureDetail: {
                exitCode: 1,
                stderrTail:
                    "=== FILE: a.c ===\n" +
                    "ERROR: This content was flagged for possible cybersecurity risk\n",
                stdoutTail: "",
                schemaError: null,
                argv: ["codex", "exec"],
            },
        })
        const html = renderSuccessRow(r)
        // One-line failure banner up top.
        expect(html).toContain("failed — codex exited with code 1")
        // Same rich detail as the Failed section: highlighted error,
        // argv, and the full stderr tail are present inline.
        expect(html).toContain('<pre class="stderr-error">')
        expect(html).toContain("flagged for possible cybersecurity risk")
        expect(html).toContain("codex exec")
        expect(html).toContain('<pre class="stderr">')
        // No longer punts the user to the Failed section.
        expect(html).not.toContain("see Failed section")
    })

    test("failure row schema-error block is rendered when present", () => {
        const r = escalateRecord({
            failureDetail: {
                exitCode: 1,
                stderrTail: "",
                stdoutTail: "",
                schemaError: { code: "SCHEMA_INVALID", message: "bad enum" },
                argv: null,
            },
        })
        const html = renderFailureRow(r)
        expect(html).toContain("SCHEMA_INVALID")
        expect(html).toContain("bad enum")
    })

    test("failure row tolerates a non-string r.reason (coerces before slice)", () => {
        // Defensive: archive blobs come from disk; a hand-edited file
        // could leave reason as e.g. a number. The renderer must not
        // TypeError on `.slice` / `.length`.
        const evil = escalateRecord({ reason: 12345 })
        expect(() => renderFailureRow(evil)).not.toThrow()
        const html = renderFailureRow(evil)
        expect(html).toContain("12345")
    })

    test("failure row tolerates a null r.reason (falls back to em-dash)", () => {
        const evil = escalateRecord({ reason: null })
        expect(() => renderFailureRow(evil)).not.toThrow()
        const html = renderFailureRow(evil)
        // The short-reason cell shows the em-dash placeholder.
        expect(html).toContain("—")
    })

    test("failure row lifts the real ERROR line out of a noisy stderr tail (v1.1.17)", () => {
        const r = escalateRecord({
            reason: "codex exited with code 1",
            failureDetail: {
                exitCode: 1,
                stderrTail:
                    "=== FILE: a.c (untracked) ===\n" +
                    "=== FILE: b.c (untracked) ===\n" +
                    "<<<END_REVIEW_INPUT>>>\n" +
                    "ERROR: This content was flagged for possible cybersecurity risk … join the Trusted Access for Cyber program\n" +
                    "ERROR: This content was flagged for possible cybersecurity risk … join the Trusted Access for Cyber program\n",
                stdoutTail: "",
                schemaError: null,
                argv: ["codex", "exec"],
            },
        })
        const html = renderFailureRow(r)
        // The highlighted block exists and carries the real message.
        expect(html).toContain('<pre class="stderr-error">')
        expect(html).toContain("flagged for possible cybersecurity risk")
        // Duplicate ERROR line is collapsed to a single occurrence in the
        // highlight block (the full tail below may still contain both).
        const highlight = html.slice(html.indexOf('class="stderr-error"'))
        const inBlock = highlight.slice(0, highlight.indexOf("</pre>") + 6)
        expect(inBlock.match(/cybersecurity risk/g)?.length).toBe(1)
    })

    test("failure row omits the error highlight when stderr has no ERROR line", () => {
        const r = escalateRecord({
            failureDetail: {
                exitCode: 1,
                stderrTail: "just some warnings, nothing fatal here",
                stdoutTail: "",
                schemaError: null,
                argv: null,
            },
        })
        const html = renderFailureRow(r)
        expect(html).not.toContain("stderr-error")
    })

    test("long status names use the shortened label in the summary row, full name in the title attribute", () => {
        const r = issuesRecord({ status: "GOOD_TO_GO_WITH_NOTES" })
        const html = renderSuccessRow(r)
        // Shortened label shows in the cramped summary cell.
        expect(html).toContain("GO_WITH_NOTES")
        // Full canonical name preserved in the hover title.
        expect(html).toContain('title="GOOD_TO_GO_WITH_NOTES"')
        // No raw "WITH_NOTES" without the GO_ prefix.
        expect(html).not.toMatch(/>GOOD_TO_GO_WITH_NOTES</)
    })

    test("ESCALATE rows now render inside the reviews list with the failure reason in the body", () => {
        const r = escalateRecord()
        const html = renderSuccessRow(r)
        expect(html).toContain("ESCALATE")
        // Body shows the (truncated) reason, NOT "clean review".
        expect(html).toContain("gemini exited with code 41")
        expect(html).not.toContain("clean review")
    })

    test("reviews rows carry an id derived from the record's _id (for chart deep-linking)", () => {
        const html = renderSuccessRow({ ...goodRecord(), _id: "review-7" })
        expect(html).toMatch(/<details id="review-7">/)
    })

    test("chart wraps each bar in <a href='#review-N'> so clicks deep-link to rows", () => {
        // Two records, both tagged with _id by renderDashboard.
        const html = renderDashboard({
            version: "0.1.7",
            config: baseConfig(),
            records: [goodRecord(), issuesRecord()],
        })
        // Two anchors, one per record.
        expect(
            html.match(/<a href="#review-\d+" class="bar-link">/g)
        ).toHaveLength(2)
        // The matching rows carry the same ids.
        expect(html).toContain('<details id="review-0">')
        expect(html).toContain('<details id="review-1">')
    })

    test("failed section heading is rendered in red (matches ESCALATE bar color)", () => {
        const html = renderDashboard({
            version: "0.1.7",
            config: baseConfig(),
            records: [escalateRecord()],
        })
        // The CSS color value the chart uses for ESCALATE bars.
        expect(html).toMatch(/<h2 style="color:#ef4444">failed · 1<\/h2>/)
    })

    test("chart uses a linear scale: a 5s bar is ~5x taller than a 1s bar", () => {
        // Construct two records, one at maxDur and one at 1/5 of it.
        const fast = goodRecord({ durationMs: 1000 })
        const slow = goodRecord({ durationMs: 5000 })
        const svg = renderChart([fast, slow])
        // Pull the height attributes from the two <rect> elements.
        const heights = [...svg.matchAll(/height="([\d.]+)"/g)].map((m) =>
            parseFloat(m[1])
        )
        expect(heights).toHaveLength(2)
        // Linear: 1000/5000 = 0.2 ratio. Allow ±0.05 for the min-px floor.
        const ratio = Math.min(...heights) / Math.max(...heights)
        expect(ratio).toBeGreaterThan(0.15)
        expect(ratio).toBeLessThan(0.25)
    })

    test("chart enforces a minimum bar height so sub-1% durations stay visible", () => {
        // A 10ms bar next to a 300s bar would be a hairline in a pure
        // linear scale; we floor at 2px so it stays clickable.
        const tiny = goodRecord({ durationMs: 10 })
        const huge = goodRecord({ durationMs: 300_000 })
        const svg = renderChart([huge, tiny])
        const heights = [...svg.matchAll(/height="([\d.]+)"/g)].map((m) =>
            parseFloat(m[1])
        )
        // Smallest height >= 2 (the MIN_BAR_PX floor).
        expect(Math.min(...heights)).toBeGreaterThanOrEqual(2)
    })

    test("hash-target JS is inlined at the bottom of the document", () => {
        const html = renderDashboard({
            version: "0.1.7",
            config: baseConfig(),
            records: [],
        })
        expect(html).toContain("<script>")
        expect(html).toContain("hashchange")
        expect(html).toContain("scrollIntoView")
        // No external script source — keep the dashboard a single file.
        expect(html).not.toMatch(/<script[^>]+src=/)
    })

    test("the inline JS block is syntactically valid", () => {
        // Regression for v1.1.7: backslashes inside the renderDashboard
        // template literal get collapsed when the template evaluates,
        // so anything that needs a literal `\` in the served JS (e.g.
        // a regex like /(["\\])/g) must be double-escaped in source.
        // A typo there hard-fails the second IIFE and the in-flight
        // polling never starts. Parse-check the served JS so this
        // regression can't recur.
        const html = renderDashboard({
            version: "1.1.7",
            config: baseConfig(),
            records: [],
        })
        // Pull every <script> block that isn't application/json.
        const re =
            /<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/g
        const blocks = []
        let m
        while ((m = re.exec(html)) !== null) blocks.push(m[1])
        expect(blocks.length).toBeGreaterThan(0)
        for (const body of blocks) {
            expect(() => new Function(body)).not.toThrow()
        }
    })
})

describe("createDashboardPageHandler", () => {
    const mkRes = () => {
        const r = {
            headers: {},
            statusCode: 200,
            body: "",
            setHeader(k, v) {
                this.headers[k.toLowerCase()] = v
            },
            status(c) {
                this.statusCode = c
                return this
            },
            send(b) {
                this.body = b
                return this
            },
        }
        return r
    }

    test("read-only visitors receive no action token", () => {
        const res = mkRes()
        createDashboardPageHandler(() => ({ csrfToken: "secret" }))(
            { dashboardReadOnly: true },
            res
        )
        expect(res.body).toContain('data-csrf=""')
        expect(res.body).toContain('data-read-only="true"')
        expect(res.body).toContain("Read-only access")
        expect(res.body).toContain('href="/manifest.webmanifest"')
    })

    test("returns text/html with no-store", () => {
        const handler = createDashboardPageHandler(() => ({
            archive: { readRecent: () => [] },
            config: { reviewer: { provider: "codex" } },
            summarize: (c) => ({ provider: c?.reviewer?.provider ?? "codex" }),
            version: "0.1.3",
            startedAt: Date.now() - 5000,
        }))
        expect(typeof handler).toBe("function")
        const res = mkRes()
        handler({}, res)
        expect(res.statusCode).toBe(200)
        expect(res.headers["content-type"]).toMatch(/text\/html/)
        expect(res.headers["cache-control"]).toBe("no-store")
        expect(res.body).toMatch(/^<!doctype html>/)
        expect(res.body).toContain("v0.1.3")
    })

    test("tolerates an archive without readRecent (renders empty dashboard)", () => {
        const handler = createDashboardPageHandler(() => ({
            archive: null,
            config: null,
            summarize: () => null,
            version: "0.1.3",
            startedAt: 0,
        }))
        const res = mkRes()
        handler({}, res)
        expect(res.statusCode).toBe(200)
        expect(res.body).toContain("no reviews yet")
    })

    test("uses metrics.snapshot() if provided as a live object", () => {
        const snapshots = []
        const fakeMetrics = {
            snapshot: () => {
                snapshots.push("called")
                return { reviewed: 4, shortCircuit: 1, errors: 2 }
            },
        }
        const handler = createDashboardPageHandler(() => ({
            archive: null,
            config: null,
            summarize: () => null,
            version: "0.1.3",
            startedAt: 0,
            metrics: fakeMetrics,
        }))
        const res = mkRes()
        handler({}, res)
        expect(snapshots).toHaveLength(1)
        expect(res.body).toContain("request mix")
        // 4+1+2 = 7 total; reviewed = 4/7 = 57.1%
        expect(res.body).toContain("57.1%")
    })
})

describe("renderRequestPie", () => {
    test("renders the empty-state circle when no requests have been recorded", () => {
        const svg = renderRequestPie({
            reviewed: 0,
            shortCircuit: 0,
            errors: 0,
        })
        expect(svg).toContain("no requests")
        expect(svg).toContain("pie-empty")
    })

    test("renders one slice per non-zero bucket with the right colors", () => {
        const svg = renderRequestPie({
            reviewed: 5,
            shortCircuit: 3,
            errors: 2,
        })
        // STATUS_COLORS.GOOD_TO_GO = #4ade80 (reviewed)
        expect(svg).toContain("#4ade80")
        // STATUS_COLORS.NO_PROGRESS_WITH_OPEN_ISSUES = #6366f1 (shortCircuit)
        expect(svg).toContain("#6366f1")
        // STATUS_COLORS.ESCALATE = #ef4444 (errors)
        expect(svg).toContain("#ef4444")
        // 3 paths, one per slice.
        expect(svg.match(/<path /g)?.length).toBe(3)
    })

    test("draws a full circle when only one bucket is non-zero (avoids degenerate 360° arc)", () => {
        const svg = renderRequestPie({
            reviewed: 7,
            shortCircuit: 0,
            errors: 0,
        })
        // Pie shape is a <circle>, not an SVG path arc.
        expect(svg).toMatch(/<circle [^>]*fill="#4ade80"/)
        expect(svg).not.toMatch(/<path /)
    })

    test("callouts only render for non-zero buckets (no clutter for empty slices)", () => {
        const svg = renderRequestPie({
            reviewed: 1,
            shortCircuit: 0,
            errors: 0,
        })
        expect(svg).toContain("reviewed")
        expect(svg).toContain("100.0%")
        // Empty buckets do NOT get a callout label.
        expect(svg).not.toContain("short-circuit")
        expect(svg).not.toContain("errors")
    })

    test("each visible slice has a callout with label, count, percentage", () => {
        const svg = renderRequestPie({
            reviewed: 2,
            shortCircuit: 1,
            errors: 1,
        })
        expect(svg).toContain("reviewed")
        expect(svg).toContain("short-circuit")
        expect(svg).toContain("errors")
        expect(svg).toContain("2 · 50.0%")
        expect(svg).toContain("1 · 25.0%")
        // Three callout groups for three visible slices.
        expect(svg.match(/<g class="callout">/g)?.length).toBe(3)
    })

    test("hover title carries label, count, and percentage", () => {
        const svg = renderRequestPie({
            reviewed: 1,
            shortCircuit: 1,
            errors: 0,
        })
        expect(svg).toMatch(/<title>reviewed · 1 · 50\.0%<\/title>/)
        expect(svg).toMatch(/<title>short-circuit · 1 · 50\.0%<\/title>/)
    })

    test("defends against null/undefined metrics", () => {
        const a = renderRequestPie(null)
        const b = renderRequestPie(undefined)
        expect(a).toContain("no requests")
        expect(b).toContain("no requests")
    })
})

describe("computeAxisTicks", () => {
    const { computeAxisTicks, fmtAxisLabel } = __test__

    test("returns percent ticks when max is below 1 minute", () => {
        // 30s max → 0.25/0.5/0.75/1× ticks.
        expect(computeAxisTicks(30000)).toEqual([7500, 15000, 22500, 30000])
    })

    test("returns whole-minute ticks when max is at least 1 minute", () => {
        // 5m 50s → ticks at 1m, 2m, 3m, 4m, 5m.
        expect(computeAxisTicks(350000)).toEqual([
            60000, 120000, 180000, 240000, 300000,
        ])
    })

    test("steps up to keep tick count bounded for very long maxes", () => {
        // 30m max → step would be 5m (ceil(30/6)) so ticks at 5,10,15,20,25,30 min.
        expect(computeAxisTicks(30 * 60000)).toEqual([
            5 * 60000,
            10 * 60000,
            15 * 60000,
            20 * 60000,
            25 * 60000,
            30 * 60000,
        ])
    })

    test("returns [] for non-positive or non-numeric input", () => {
        expect(computeAxisTicks(0)).toEqual([])
        expect(computeAxisTicks(-5)).toEqual([])
        expect(computeAxisTicks(null)).toEqual([])
        expect(computeAxisTicks(undefined)).toEqual([])
    })

    test("fmtAxisLabel formats whole minutes as 'Nm'", () => {
        expect(fmtAxisLabel(60000)).toBe("1m")
        expect(fmtAxisLabel(180000)).toBe("3m")
        // Sub-minute falls through to fmtMs.
        expect(fmtAxisLabel(30000)).toBe("30.0s")
        // Non-whole minute also falls through.
        expect(fmtAxisLabel(75000)).toBe("1m 15s")
    })

    test("chart Y-axis labels use whole-minute notation for >1m maxes", () => {
        const records = [
            {
                ts: "2026-05-24T10:00:00Z",
                durationMs: 350000,
                status: "GOOD_TO_GO",
                findingsCount: 0,
                context: "x",
            },
        ]
        const svg = renderChart(records)
        expect(svg).toContain(">1m<")
        expect(svg).toContain(">5m<")
        // No "1m 28s" style mid-fraction labels.
        expect(svg).not.toMatch(/>1m \d+s</)
    })
})

describe("fmtElapsed", () => {
    test("seconds under a minute", () => {
        expect(fmtElapsed(0)).toBe("0s")
        expect(fmtElapsed(12000)).toBe("12s")
        expect(fmtElapsed(59000)).toBe("59s")
    })
    test("minutes with zero-padded seconds", () => {
        expect(fmtElapsed(60000)).toBe("1m 00s")
        expect(fmtElapsed(185000)).toBe("3m 05s")
    })
    test("hours with zero-padded minutes", () => {
        expect(fmtElapsed(3600000)).toBe("1h 00m")
        expect(fmtElapsed(3720000)).toBe("1h 02m")
    })
    test("guards non-numbers and negatives", () => {
        expect(fmtElapsed(undefined)).toBe("0s")
        expect(fmtElapsed(-5)).toBe("0s")
    })
})

describe("renderInFlight", () => {
    test("empty state shows 'no reviews in flight' and zero count", () => {
        const html = renderInFlight([])
        expect(html).toContain("no reviews in flight")
        expect(html).toContain('id="inflight-count">0<')
        // No blinking dots when idle.
        expect(html).not.toContain('class="dot"')
    })

    test("renders a blinking dot, repo:branch, elapsed, and data-started per row", () => {
        const html = renderInFlight([
            {
                repo: "mobile",
                branch: "tmi",
                provider: "codex",
                force: false,
                startedAt: 1000,
                elapsedMs: 42000,
            },
        ])
        expect(html).toContain('id="inflight-count">1<')
        expect(html).toContain('class="dot"')
        expect(html).toContain("mobile:tmi")
        expect(html).toContain('data-started="1000"')
        expect(html).toContain("42s")
        expect(html).toContain("codex")
    })

    test("marks force requests and escapes context", () => {
        const html = renderInFlight([
            {
                repo: "<x>",
                branch: "b",
                provider: "gemini",
                force: true,
                startedAt: 5,
                elapsedMs: 1000,
            },
        ])
        expect(html).toContain('if-tag force">force')
        expect(html).toContain("&lt;x&gt;:b")
        expect(html).not.toContain("<x>:b")
    })
})

describe("fmtHms", () => {
    const { fmtHms } = __test__
    test("always emits H:MM:SS with zero-padded m/s", () => {
        expect(fmtHms(0)).toBe("0:00:00")
        expect(fmtHms(45000)).toBe("0:00:45")
        expect(fmtHms(725000)).toBe("0:12:05")
        expect(fmtHms(3725000)).toBe("1:02:05")
    })
    test("guards non-numbers and negatives", () => {
        expect(fmtHms(undefined)).toBe("0:00:00")
        expect(fmtHms(null)).toBe("0:00:00")
        expect(fmtHms(-5)).toBe("0:00:00")
    })
    test("sub-second durations round down to zero", () => {
        expect(fmtHms(999)).toBe("0:00:00")
        expect(fmtHms(1000)).toBe("0:00:01")
    })
})

describe("sumDurationByStatus", () => {
    const { sumDurationByStatus } = __test__
    test("only the four archived statuses count toward the total", () => {
        const out = sumDurationByStatus([
            { status: "GOOD_TO_GO", durationMs: 1000 },
            { status: "ISSUES", durationMs: 2000 },
            { status: "GOOD_TO_GO_WITH_NOTES", durationMs: 3000 },
            { status: "ESCALATE", durationMs: 4000 },
            // Non-archived statuses do not contribute.
            { status: "NO_CHANGES", durationMs: 99999 },
            { status: "NO_PROGRESS_WITH_OPEN_ISSUES", durationMs: 99999 },
            // Garbage skipped.
            { durationMs: 50 },
            null,
            { status: "GOOD_TO_GO", durationMs: -1 },
            { status: "GOOD_TO_GO", durationMs: "nope" },
        ])
        expect(out.total).toBe(10000)
        expect(out.totals).toEqual({
            GOOD_TO_GO: 1000,
            GOOD_TO_GO_WITH_NOTES: 3000,
            ISSUES: 2000,
            ESCALATE: 4000,
        })
    })
})

describe("renderDurationPie", () => {
    const { renderDurationPie } = __test__

    test("empty input renders an empty-state circle, no slices", () => {
        const svg = renderDurationPie([])
        expect(svg).toContain("no reviews yet")
        expect(svg).not.toContain("<path ")
    })

    test("zero-only durations render the empty state", () => {
        const svg = renderDurationPie([
            { status: "GOOD_TO_GO", durationMs: 0 },
            { status: "ISSUES", durationMs: 0 },
        ])
        expect(svg).toContain("no reviews yet")
    })

    test("single non-zero bucket renders as a full circle (avoids degenerate arc)", () => {
        const svg = renderDurationPie([
            { status: "ESCALATE", durationMs: 60000 },
        ])
        expect(svg).toMatch(/<circle [^>]*fill="#ef4444"/)
        expect(svg).not.toContain("<path ")
        // h:m:s label present.
        expect(svg).toContain("0:01:00")
    })

    test("four non-zero buckets render four paths colored to STATUS_COLORS", () => {
        const svg = renderDurationPie([
            { status: "GOOD_TO_GO", durationMs: 1000 },
            { status: "GOOD_TO_GO_WITH_NOTES", durationMs: 1000 },
            { status: "ISSUES", durationMs: 1000 },
            { status: "ESCALATE", durationMs: 1000 },
        ])
        // 4 slice paths, one per bucket.
        expect(svg.match(/<path /g)?.length).toBe(4)
        // STATUS_COLORS: green / yellow / blue / red.
        expect(svg).toContain("#4ade80")
        expect(svg).toContain("#facc15")
        expect(svg).toContain("#3b82f6")
        expect(svg).toContain("#ef4444")
    })

    test("callouts show h:m:s and percentage per slice", () => {
        const svg = renderDurationPie([
            { status: "GOOD_TO_GO", durationMs: 3 * 60 * 1000 }, // 0:03:00
            { status: "ISSUES", durationMs: 1 * 60 * 1000 }, // 0:01:00
        ])
        // 75% vs 25%
        expect(svg).toContain("0:03:00")
        expect(svg).toContain("75.0%")
        expect(svg).toContain("0:01:00")
        expect(svg).toContain("25.0%")
    })

    test("aggregates multiple records of the same status", () => {
        const svg = renderDurationPie([
            { status: "GOOD_TO_GO", durationMs: 30000 },
            { status: "GOOD_TO_GO", durationMs: 30000 },
            { status: "GOOD_TO_GO", durationMs: 60000 },
        ])
        // 30 + 30 + 60 = 120s = 0:02:00.
        expect(svg).toContain("0:02:00")
        expect(svg).toContain('data-total-ms="120000"')
    })

    test("ignores non-archived statuses (NO_CHANGES / NO_PROGRESS)", () => {
        const svg = renderDurationPie([
            { status: "GOOD_TO_GO", durationMs: 60000 },
            { status: "NO_CHANGES", durationMs: 999999 },
            { status: "NO_PROGRESS_WITH_OPEN_ISSUES", durationMs: 999999 },
        ])
        expect(svg).toContain('data-total-ms="60000"')
        // Total minus garbage; pie remains a single-bucket full circle.
        expect(svg).toMatch(/<circle [^>]*fill="#4ade80"/)
    })
})

describe("extractStderrErrors (v1.1.17)", () => {
    const { extractStderrErrors } = __test__
    test("returns only ERROR-prefixed lines, trimmed and deduped", () => {
        const tail =
            "noise line\n" +
            "  ERROR: boom\n" +
            "more noise\n" +
            "ERROR: boom\n" + // duplicate → collapsed
            "ERROR: second problem\n"
        expect(extractStderrErrors(tail)).toBe(
            "ERROR: boom\nERROR: second problem"
        )
    })
    test("empty / non-string input is safe", () => {
        expect(extractStderrErrors("")).toBe("")
        expect(extractStderrErrors(null)).toBe("")
        expect(extractStderrErrors(undefined)).toBe("")
        expect(extractStderrErrors("no errors at all")).toBe("")
    })
})

describe("sumGoodToGoByAttempt (v1.1.14)", () => {
    const { sumGoodToGoByAttempt } = __test__
    test("buckets GOOD_TO_GO records by round, folding 4+ together", () => {
        const out = sumGoodToGoByAttempt([
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 2 },
            { status: "GOOD_TO_GO", round: 3 },
            { status: "GOOD_TO_GO", round: 4 },
            { status: "GOOD_TO_GO", round: 9 },
            // Non-GOOD_TO_GO statuses do not contribute.
            { status: "ISSUES", round: 1 },
            { status: "GOOD_TO_GO_WITH_NOTES", round: 1 },
            { status: "ESCALATE", round: 2 },
            // Garbage / missing-or-bad round skipped.
            { status: "GOOD_TO_GO", round: 0 },
            { status: "GOOD_TO_GO", round: "nope" },
            { status: "GOOD_TO_GO" },
            null,
        ])
        expect(out.totals).toEqual({ 1: 2, 2: 1, 3: 1, "4+": 2 })
        expect(out.total).toBe(6)
    })

    test("defaults and null input are safe", () => {
        expect(sumGoodToGoByAttempt().total).toBe(0)
        expect(sumGoodToGoByAttempt(null).total).toBe(0)
    })

    test("prefers the attempt stamp over round, which the idle reset lowers", () => {
        const out = sumGoodToGoByAttempt([
            { status: "GOOD_TO_GO", round: 2, attempt: 37 },
            { status: "GOOD_TO_GO", round: 1, attempt: 1 },
            { status: "GOOD_TO_GO", round: 3 },
        ])
        expect(out.totals).toEqual({ 1: 1, 2: 0, 3: 1, "4+": 1 })
    })
})

describe("attemptsChartCaption", () => {
    const { attemptsChartCaption } = __test__

    test("puts the clean passes in context of every review and lists the rest", () => {
        const records = [
            { status: "GOOD_TO_GO" },
            { status: "ISSUES" },
            { status: "ISSUES" },
            { status: "GOOD_TO_GO_WITH_NOTES" },
            { status: "ESCALATE" },
        ]
        expect(attemptsChartCaption(records, 1)).toBe(
            "good-to-go attempts · 1 clean pass of 5 reviews · 2 with issues · 1 with notes · 1 failed"
        )
    })

    test("omits outcome kinds that did not occur", () => {
        expect(attemptsChartCaption([{ status: "GOOD_TO_GO" }], 1)).toBe(
            "good-to-go attempts · 1 clean pass of 1 review"
        )
        expect(attemptsChartCaption(null, 0)).toBe(
            "good-to-go attempts · 0 clean passes of 0 reviews"
        )
    })
})

describe("renderAttemptsPie (v1.1.14)", () => {
    const { renderAttemptsPie } = __test__

    test("empty input renders an empty-state circle, no slices", () => {
        const svg = renderAttemptsPie([])
        expect(svg).toContain("no good-to-go yet")
        expect(svg).not.toContain("<path ")
    })

    test("single bucket renders as a full circle (avoids degenerate arc)", () => {
        const svg = renderAttemptsPie([
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 1 },
        ])
        expect(svg).toMatch(/<circle [^>]*fill="#4ade80"/)
        expect(svg).not.toContain("<path ")
        expect(svg).toContain("1st attempt")
        expect(svg).toContain('data-gtg-total="2"')
    })

    test("multiple buckets render one path each, colored per bucket", () => {
        const svg = renderAttemptsPie([
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 2 },
            { status: "GOOD_TO_GO", round: 3 },
            { status: "GOOD_TO_GO", round: 7 },
        ])
        expect(svg.match(/<path /g)?.length).toBe(4)
        expect(svg).toContain("#4ade80")
        expect(svg).toContain("#a3e635")
        expect(svg).toContain("#facc15")
        expect(svg).toContain("#fb923c")
        expect(svg).toContain("4+ attempts")
    })

    test("callouts show count and percentage per slice", () => {
        const svg = renderAttemptsPie([
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 1 },
            { status: "GOOD_TO_GO", round: 2 },
        ])
        // 3 of 4 on the first attempt = 75%, 1 of 4 second = 25%.
        expect(svg).toContain("75.0%")
        expect(svg).toContain("25.0%")
    })
})

describe("renderControls (v0.1.35)", () => {
    const { renderControls } = __test__

    test("keeps provider control in the active-config grid", () => {
        const html = renderControls("gemini", [])
        expect(html).not.toContain('id="provider-select"')
    })

    test("context dropdown lists each as `repo:branch`, value=contextKey, sorted by key (v0.1.36)", () => {
        // Option value is the store key (not repoRoot) so multiple
        // branches of one repo don't collide and the server can
        // target the EXACT stored context.
        const html = renderControls("codex", [
            { key: "/b|main", repo: "b", repoRoot: "/b", branch: "main" },
            { key: "/a|dev", repo: "a", repoRoot: "/a", branch: "dev" },
        ])
        const optMatches = [
            ...html.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g),
        ].filter((m) => m[1].startsWith("/"))
        expect(optMatches.map((m) => m[2])).toEqual(["a:dev", "b:main"])
        expect(optMatches.map((m) => m[1])).toEqual(["/a|dev", "/b|main"])
    })

    test("two branches of the same repo each get a distinct option (v0.1.36 disambiguation)", () => {
        const html = renderControls("codex", [
            { key: "/r|main", repo: "r", repoRoot: "/r", branch: "main" },
            { key: "/r|feat", repo: "r", repoRoot: "/r", branch: "feat" },
        ])
        const opts = [
            ...html.matchAll(/<option value="(\/r\|[^"]+)">([^<]+)<\/option>/g),
        ]
        expect(opts.map((m) => m[1])).toEqual(["/r|feat", "/r|main"])
        expect(opts.map((m) => m[2])).toEqual(["r:feat", "r:main"])
    })

    test("empty contexts list shows placeholder and disables reset", () => {
        const html = renderControls("codex", [])
        expect(html).toContain("(no contexts)")
        expect(html).toMatch(/<button id="reset-button"[^>]* disabled/)
        expect(html).toMatch(/<select id="reset-context-select"[^>]* disabled/)
    })

    test("escapes repo names and branch labels", () => {
        const html = renderControls("codex", [
            { key: "k", repo: "<x>", repoRoot: "/x", branch: "b&b" },
        ])
        expect(html).toContain("&lt;x&gt;:b&amp;b")
        expect(html).not.toContain("<x>:b&b")
    })

    test("pre-selects the context with the most recent lastReviewedAt (v1.0.6)", () => {
        // Three contexts; "b:main" was reviewed most recently.
        const html = renderControls("codex", [
            {
                key: "/a|main",
                repo: "a",
                repoRoot: "/a",
                branch: "main",
                lastReviewedAt: 100,
            },
            {
                key: "/b|main",
                repo: "b",
                repoRoot: "/b",
                branch: "main",
                lastReviewedAt: 500,
            },
            {
                key: "/c|main",
                repo: "c",
                repoRoot: "/c",
                branch: "main",
                lastReviewedAt: 200,
            },
        ])
        // Exactly one CONTEXT <option> carries `selected` (filtered by
        // value-starts-with-/ to exclude the provider-select options
        // above the reset dropdown).
        const selected = [
            ...html.matchAll(
                /<option value="(\/[^"]+)" selected>([^<]+)<\/option>/g
            ),
        ]
        expect(selected).toHaveLength(1)
        expect(selected[0][1]).toBe("/b|main")
        expect(selected[0][2]).toBe("b:main")
    })

    test("falls back to no preselection when no context has been reviewed yet", () => {
        const html = renderControls("codex", [
            {
                key: "/a|main",
                repo: "a",
                repoRoot: "/a",
                branch: "main",
                lastReviewedAt: 0,
            },
            { key: "/b|main", repo: "b", repoRoot: "/b", branch: "main" }, // undefined
        ])
        // No context-option carries `selected`. (Provider options DO
        // carry one — filter by value pattern starting with `/`.)
        const ctxSelected = [
            ...html.matchAll(/<option value="(\/[^"]+)" selected>/g),
        ]
        expect(ctxSelected).toHaveLength(0)
    })

    test("ties broken by sort order: most recent wins even when alphabetically later", () => {
        // "/z|main" is alphabetically last but most recent — pre-select it.
        const html = renderControls("codex", [
            {
                key: "/a|main",
                repo: "a",
                repoRoot: "/a",
                branch: "main",
                lastReviewedAt: 50,
            },
            {
                key: "/z|main",
                repo: "z",
                repoRoot: "/z",
                branch: "main",
                lastReviewedAt: 999,
            },
        ])
        expect(html).toMatch(
            /<option value="\/z\|main" selected>z:main<\/option>/
        )
        expect(html).not.toMatch(/<option value="\/a\|main" selected>/)
    })

    test("rendered into the active config section by renderDashboard", () => {
        const html = renderDashboard({
            version: "0.1.35",
            config: { provider: "codex" },
            records: [],
            contexts: [
                { key: "/x|main", repo: "x", repoRoot: "/x", branch: "main" },
            ],
        })
        // The controls bar sits inside the active config section, BEFORE
        // the charts section opens.
        const ac = html.indexOf('aria-label="active config"')
        const ctrl = html.indexOf('aria-label="dashboard controls"')
        const charts = html.indexOf('aria-label="charts"')
        expect(ac).toBeGreaterThan(-1)
        expect(ctrl).toBeGreaterThan(ac)
        expect(ctrl).toBeLessThan(charts)
    })
})

describe("live updates (v0.1.37)", () => {
    test("provider and model presets are inline in their active-config cells", () => {
        const html = renderDashboard({
            version: "0.1.37",
            config: {
                provider: "gemini",
                model: "gemini-4-hydrogen",
                effortOrMode: "high",
            },
            records: [],
        })
        expect(html).toMatch(/<dd data-config-key="provider"><select/)
        expect(html).toContain('id="provider-select"')
        expect(html).toMatch(/<dd data-config-key="model"><select/)
        expect(html).toContain('id="reviewer-preset-select"')
        expect(html).toContain("gemini-4-carbon · low")
        expect(html).toMatch(/<option value="gemini-4-hydrogen:high" selected>/)
    })

    test("client script wires section refresh on in-flight count drop", () => {
        const html = renderDashboard({ version: "x", records: [] })
        // The in-flight render compares list.length to the previous
        // count and calls refreshSections on a drop.
        expect(html).toContain("list.length < prev")
        expect(html).toContain("refreshSections()")
        // refreshSections fetches the dashboard HTML and swaps the
        // archive-dependent sections by aria-label.
        expect(html).toContain('fetch("/", { cache: "no-store" })')
        for (const section of ["charts", "timeline", "reviews", "failed"]) {
            expect(html).toContain(`"${section}"`)
        }
    })

    test("provider and model switchers refresh the inline config controls", () => {
        const html = renderDashboard({
            version: "x",
            config: {
                provider: "codex",
                model: "gpt-5.5",
                effortOrMode: "high",
            },
            records: [],
        })
        expect(html).toContain('data-config-key="provider"')
        expect(html).toContain('send("PUT", "/dashboard/provider"')
        expect(html).toContain('send("PUT", "/dashboard/reviewer-preset"')
        expect(html).toContain("refreshSections();")
    })

    test("reset button also triggers a section refresh on success", () => {
        const html = renderDashboard({ version: "x", records: [] })
        // The reset success branch must call refreshSections so the
        // counters / timeline mirror the cleared state.
        const resetIdx = html.indexOf("/dashboard/reset")
        expect(resetIdx).toBeGreaterThan(-1)
        const refreshIdx = html.indexOf("refreshSections()", resetIdx)
        expect(refreshIdx).toBeGreaterThan(resetIdx)
    })
})

describe("URL hash + reset-selector sync on details toggle (v1.0.8)", () => {
    test("inline script listens for toggle events at the document level", () => {
        const html = renderDashboard({ version: "x", records: [] })
        // Capture-phase listener so it picks up details inside
        // refreshed sections without re-wiring.
        expect(html).toContain('document.addEventListener("toggle"')
        // The capture-phase `true` argument has to be there for
        // non-bubbling toggle events.
        expect(html).toMatch(
            /document\.addEventListener\("toggle"[\s\S]+?true\)/
        )
    })

    test("expanding a row updates the URL hash; collapsing the targeted row clears it", () => {
        const html = renderDashboard({ version: "x", records: [] })
        // setHash via history.replaceState — both branches present.
        expect(html).toContain("history.replaceState")
        expect(html).toContain('"#" + hash')
        // Collapse branch clears the hash via location.pathname.
        expect(html).toContain("location.pathname + location.search")
    })

    test("expanding a row points the reset selector at the row's context key (v1.0.9)", () => {
        const html = renderDashboard({ version: "x", records: [] })
        // syncResetToKey walks #reset-context-select matching by
        // option VALUE (the store key), driven by data-context-key
        // on the row — never the visible label, which can collide
        // when two repos share a basename.
        expect(html).toContain("syncResetToKey")
        expect(html).toContain("reset-context-select")
        expect(html).toContain('getAttribute("data-context-key")')
        // The brittle label-match path is gone.
        expect(html).not.toContain("syncResetToContext")
    })
})

describe("dashboard hardening (v1.0.9)", () => {
    test("placeholder option fires the 'no context selected' guard when nothing was reviewed yet", () => {
        // The store has contexts but none has lastReviewedAt.
        const html = renderDashboard({
            version: "x",
            records: [],
            contexts: [
                {
                    key: "/a|main",
                    repo: "a",
                    repoRoot: "/a",
                    branch: "main",
                    lastReviewedAt: 0,
                },
                { key: "/b|dev", repo: "b", repoRoot: "/b", branch: "dev" },
            ],
        })
        // A real, default-selected, empty-value option sits above the
        // actual context options so clicking Reset routes through the
        // client guard instead of clearing an arbitrary first context.
        expect(html).toContain(
            '<option value="" selected>(choose a context)</option>'
        )
        // The two real options exist but none carries `selected`.
        const ctxSelected = [
            ...html.matchAll(/<option value="\/[^"]+" selected>/g),
        ]
        expect(ctxSelected).toHaveLength(0)
    })

    test("placeholder is NOT shown when the most-recent rule picks a winner", () => {
        const html = renderDashboard({
            version: "x",
            records: [],
            contexts: [
                {
                    key: "/a|main",
                    repo: "a",
                    repoRoot: "/a",
                    branch: "main",
                    lastReviewedAt: 100,
                },
            ],
        })
        expect(html).not.toContain("(choose a context)")
    })

    test("review rows carry data-context-key when the (repo, branch) resolves to ONE context", () => {
        // Use the REALISTIC store.list() shape: contexts have no
        // `repo` field — just repoRoot + branch. The renderer must
        // derive the basename for matching. (Before v1.0.10 it
        // didn't, and no row ever got a key in production.)
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/Users/leo/work/review|main",
                    repoRoot: "/Users/leo/work/review",
                    branch: "main",
                    lastReviewedAt: 1,
                },
            ],
            records: [
                {
                    ts: "2026-06-01T00:00:00Z",
                    context: "review:main",
                    repo: "review",
                    branch: "main",
                    status: "GOOD_TO_GO",
                    durationMs: 1000,
                    findingsCount: 0,
                    blockingCount: 0,
                    droppedCount: 0,
                    provider: "codex",
                    model: "x",
                    round: 1,
                    blockCount: 0,
                    trigger: "stop_hook",
                    findings: [],
                    failureDetail: null,
                },
            ],
        })
        expect(html).toContain('data-context-key="/Users/leo/work/review|main"')
    })

    test("review rows OMIT data-context-key when (repo, branch) is ambiguous (two repos with same basename)", () => {
        // Two distinct repos both named "review" at different paths,
        // both on branch "main" — the label "review:main" maps to
        // two store keys, so we can't pick safely. The renderer omits
        // data-context-key entirely; the client toggle handler then
        // leaves the Reset selector alone.
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/a/review|main",
                    repoRoot: "/a/review",
                    branch: "main",
                    lastReviewedAt: 1,
                },
                {
                    key: "/b/review|main",
                    repoRoot: "/b/review",
                    branch: "main",
                    lastReviewedAt: 1,
                },
            ],
            records: [
                {
                    ts: "2026-06-01T00:00:00Z",
                    context: "review:main",
                    repo: "review",
                    branch: "main",
                    status: "GOOD_TO_GO",
                    durationMs: 1000,
                    findingsCount: 0,
                    blockingCount: 0,
                    droppedCount: 0,
                    provider: "codex",
                    model: "x",
                    round: 1,
                    blockCount: 0,
                    trigger: "stop_hook",
                    findings: [],
                    failureDetail: null,
                },
            ],
        })
        // No data-context-key attribute on the row → client gracefully skips sync.
        expect(html).not.toMatch(
            /<details[^>]*data-context-key="\/[ab]\/review\|main"/
        )
    })
})

describe("exclusions UI (v1.1)", () => {
    const buildHtml = (over = {}) =>
        renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/r|main",
                    repoRoot: "/r",
                    branch: "main",
                    lastReviewedAt: 100,
                    exclusions: [
                        {
                            file: "a.js",
                            message: "old issue",
                            excludedAt: 7,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                    ],
                },
            ],
            records: [
                {
                    ts: "2026-06-01T00:00:00Z",
                    context: "r:main",
                    repo: "r",
                    branch: "main",
                    status: "ISSUES",
                    durationMs: 1000,
                    findingsCount: 2,
                    blockingCount: 2,
                    droppedCount: 0,
                    provider: "codex",
                    model: "x",
                    round: 1,
                    blockCount: 0,
                    trigger: "stop_hook",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "old issue",
                        },
                        {
                            file: "b.js",
                            line: 2,
                            severity: "blocker",
                            category: "bug",
                            message: "new issue",
                        },
                    ],
                    failureDetail: null,
                },
            ],
            ...over,
        })

    test("renders Exclude on un-excluded findings and Include on already-excluded ones", () => {
        const html = buildHtml()
        // Inline button for the excluded finding: action=remove, label=Include.
        expect(html).toMatch(
            /<button class="excl-btn[^"]*" type="button"[^>]*data-file="a\.js"[^>]*data-action="remove"[^>]*>Include<\/button>/
        )
        // Inline button for the un-excluded finding: action=add, label=Exclude.
        expect(html).toMatch(
            /<button class="excl-btn[^"]*" type="button"[^>]*data-file="b\.js"[^>]*data-action="add"[^>]*>Exclude<\/button>/
        )
    })

    test("renders the panel listing every context's exclusions (v1.1.11)", () => {
        const html = buildHtml()
        expect(html).toContain('aria-label="exclusions"')
        // v1.1.12: panel is a <details> collapsed by default.
        expect(html).toMatch(/<details class="exclusions"/)
        expect(html).not.toMatch(/<details class="exclusions"[^>]*\bopen\b/)
        // Header shows a total count, yellow class applied when > 0.
        expect(html).toMatch(/id="exclusions-count" class="exc-count warn">1</)
        // Group header carries the context key.
        expect(html).toMatch(/class="exc-group-header">\/r\|main<\/div>/)
        // Row exists for the excluded entry.
        expect(html).toMatch(
            /class="exc-row"[^]*data-file="a\.js"[^]*data-action="remove"/
        )
        expect(html).toContain('id="exclusions-data"')
    })

    test("zero exclusions: count cell omits the warn class (v1.1.12)", () => {
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/a|main",
                    repoRoot: "/a",
                    branch: "main",
                    lastReviewedAt: 1,
                    exclusions: [],
                },
            ],
            records: [],
        })
        expect(html).toMatch(/id="exclusions-count" class="exc-count">0</)
    })

    test("panel groups exclusions per context and skips empty contexts (v1.1.11)", () => {
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/a|main",
                    repoRoot: "/a",
                    branch: "main",
                    lastReviewedAt: 1,
                    exclusions: [
                        {
                            file: "x.js",
                            message: "ax",
                            excludedAt: 1,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                    ],
                },
                {
                    key: "/b|main",
                    repoRoot: "/b",
                    branch: "main",
                    lastReviewedAt: 2,
                    exclusions: [], // empty: should be omitted from panel body
                },
                {
                    key: "/c|main",
                    repoRoot: "/c",
                    branch: "main",
                    lastReviewedAt: 3,
                    exclusions: [
                        {
                            file: "y.js",
                            message: "cy",
                            excludedAt: 1,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                        {
                            file: "z.js",
                            message: "cz",
                            excludedAt: 1,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                    ],
                },
            ],
            records: [],
        })
        // Total count across all contexts.
        expect(html).toMatch(/id="exclusions-count" class="exc-count warn">3</)
        // Both non-empty groups are rendered.
        expect(html).toMatch(/exc-group-header">\/a\|main</)
        expect(html).toMatch(/exc-group-header">\/c\|main</)
        // The empty context is skipped.
        expect(html).not.toMatch(/exc-group-header">\/b\|main</)
        // All three exclusion rows are present.
        expect(html).toMatch(/data-file="x\.js"/)
        expect(html).toMatch(/data-file="y\.js"/)
        expect(html).toMatch(/data-file="z\.js"/)
    })

    test("ambiguous (repo, branch) row gets NO inline buttons (can't disambiguate)", () => {
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/a/r|main",
                    repoRoot: "/a/r",
                    branch: "main",
                    lastReviewedAt: 1,
                },
                {
                    key: "/b/r|main",
                    repoRoot: "/b/r",
                    branch: "main",
                    lastReviewedAt: 1,
                },
            ],
            records: [
                {
                    ts: "x",
                    context: "r:main",
                    repo: "r",
                    branch: "main",
                    status: "ISSUES",
                    durationMs: 1,
                    findingsCount: 1,
                    blockingCount: 1,
                    droppedCount: 0,
                    provider: "codex",
                    model: "x",
                    round: 1,
                    blockCount: 0,
                    trigger: "stop_hook",
                    findings: [
                        {
                            file: "a.js",
                            line: 1,
                            severity: "blocker",
                            category: "bug",
                            message: "x",
                        },
                    ],
                    failureDetail: null,
                },
            ],
        })
        // The finding list exists but carries no inline excl-btn.
        expect(html).toContain('<ul class="findings">')
        const buttons = [
            ...html.matchAll(/<button class="excl-btn[^>]+data-file="a\.js"/g),
        ]
        // Zero matches means the inline button is gone. (Dedicated
        // panel might still render an empty body.)
        expect(buttons).toHaveLength(0)
    })

    test("dashboard wires the exclusion click handler (v1.1.11: no per-selector binding)", () => {
        const html = buildHtml()
        expect(html).toContain(
            'e.target.closest && e.target.closest(".excl-btn")'
        )
        expect(html).toContain('"/dashboard/exclusions"')
    })
})

describe("exclusions data island is parseable JSON (v1.1.1)", () => {
    const extractScript = (html) => {
        const m = html.match(
            /<script type="application\/json" id="exclusions-data">([\s\S]*?)<\/script>/
        )
        return m ? m[1] : null
    }

    test("script body is raw JSON — JSON.parse succeeds with the real contexts", () => {
        // HTML entity escaping (the old bug) would produce &quot;
        // inside the script and JSON.parse would throw. The new
        // script-safe escape uses < for < etc., leaving JSON
        // quotes intact.
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/r|main",
                    repoRoot: "/r",
                    branch: "main",
                    lastReviewedAt: 1,
                    exclusions: [
                        {
                            file: "a.js",
                            message: "noise",
                            excludedAt: 7,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                    ],
                },
            ],
            records: [],
        })
        const raw = extractScript(html)
        expect(raw).toBeTruthy()
        // textContent of a <script> tag is raw text — no HTML entity
        // decoding. The OLD output `&quot;...&quot;` would crash here.
        const parsed = JSON.parse(raw)
        expect(parsed["/r|main"]).toEqual([
            {
                file: "a.js",
                message: "noise",
                excludedAt: 7,
                expiresAt: Number.MAX_SAFE_INTEGER,
            },
        ])
    })

    test("dangerous </script> sequences in the JSON payload don't break out of the tag", () => {
        // A hand-crafted exclusion message containing </script> would
        // close the tag if we emitted raw < — verify the escape
        // converts < to < so the closer is harmless data.
        const html = renderDashboard({
            version: "x",
            contexts: [
                {
                    key: "/r|main",
                    repoRoot: "/r",
                    branch: "main",
                    lastReviewedAt: 1,
                    exclusions: [
                        {
                            file: "evil.js",
                            message: "</script><script>alert(1)</script>",
                            excludedAt: 1,
                            expiresAt: Number.MAX_SAFE_INTEGER,
                        },
                    ],
                },
            ],
            records: [],
        })
        const raw = extractScript(html)
        expect(raw).toBeTruthy()
        // No literal </script> inside the script body.
        expect(raw).not.toMatch(/<\/script/i)
        // But the original characters survive once JSON.parse decodes
        // the < escapes back to <.
        const parsed = JSON.parse(raw)
        expect(parsed["/r|main"][0].message).toBe(
            "</script><script>alert(1)</script>"
        )
    })
})

describe("reload controls, versions and page safety (hot-reload plan §5.8)", () => {
    const shell = (reload = {}) => ({
        shellVersion: "s1",
        coreVersion: "c2",
        reload: {
            loadedAt: "2026-10-07T12:00:00.000Z",
            previousVersion: null,
            activeReviews: 0,
            pending: null,
            history: [],
            ...reload,
        },
    })
    const pending = (over = {}) => ({
        kind: "reload",
        to: "c3",
        requestedAt: Date.parse("2026-10-07T12:00:00.000Z"),
        configChanges: [],
        swapping: false,
        holding: false,
        holdingSince: null,
        heldNow: 0,
        releasedAtDeadline: 0,
        ...over,
    })

    test("the version line names shell, core, load time and applied reloads", () => {
        const html = renderVersions(
            shell({
                history: [
                    { at: 3, kind: "reload", ok: true },
                    { at: 2, kind: "reload", ok: false, error: "old" },
                    { at: 1, kind: "rollback", ok: true },
                ],
            })
        )
        expect(html).toContain("shell <code>s1</code>")
        expect(html).toContain("core <code>c2</code> loaded")
        expect(html).toContain("2 reloads")
        // Only a failure that is the latest outcome is shown.
        expect(html).not.toContain("failed")
    })

    test("the latest failed reload is shown, escaped", () => {
        const html = renderVersions(
            shell({
                history: [
                    { at: 1, kind: "reload", ok: false, error: "<bad> config" },
                ],
            })
        )
        expect(html).toContain("0 reloads")
        expect(html).toContain("last reload failed: &lt;bad&gt; config")
        expect(
            renderVersions(shell({ history: [{ at: 1, ok: false }] }))
        ).toContain("unknown error")
        expect(renderVersions(null)).toBe(
            '<div class="meta" id="versions"></div>'
        )
        expect(
            renderVersions({ reload: { history: [{ at: 1, ok: true }] } })
        ).toContain("· 1 reload</div>")
    })

    test("idle: only Reload, plus Roll back while a previous core is in memory", () => {
        const idle = renderReloadPanel(shell())
        expect(idle).toContain('data-reload-action="reload"')
        expect(idle).not.toContain('data-reload-action="rollback"')
        expect(idle).not.toContain('data-reload-action="now"')
        const withPrevious = renderReloadPanel(shell({ previousVersion: "c1" }))
        expect(withPrevious).toContain("roll back to c1")
        expect(renderReloadPanel(null)).toBe("")
    })

    test("pending: cancel and apply now, who it waits for, and when holding starts", () => {
        const html = renderReloadPanel(
            shell({
                activeReviews: 2,
                pending: pending({ configChanges: ["limits.maxBlocks"] }),
            }),
            { maxWaitMinutes: 5 }
        )
        expect(html).toContain('data-reload-action="cancel"')
        expect(html).toContain('data-reload-action="now"')
        expect(html).toContain(
            "Reload to <code>c3</code> pending — waiting for 2 reviews"
        )
        expect(html).toContain("config: limits.maxBlocks")
        expect(html).toContain("new reviews will be held from 2026-10-07")
    })

    test("pending while holding, a rollback, and a swap in progress", () => {
        const holding = renderReloadPanel(
            shell({
                activeReviews: 1,
                pending: pending({
                    kind: "rollback",
                    holding: true,
                    holdingSince: Date.parse("2026-10-07T12:05:00.000Z"),
                    heldNow: 3,
                    releasedAtDeadline: 1,
                }),
            })
        )
        expect(holding).toContain("Rollback to <code>c3</code>")
        expect(holding).toContain("waiting for 1 review (see in flight)")
        expect(holding).toContain("(3 held, 1 released at their hold deadline)")
        const swapping = renderReloadPanel(
            shell({ pending: pending({ swapping: true }) })
        )
        expect(swapping).toContain("swapping now")
    })

    test("the stamp changes with anything the panel shows", () => {
        const base = reloadStamp(shell())
        expect(reloadStamp(null)).toBe("")
        for (const changed of [
            shell({ previousVersion: "c1" }),
            shell({ activeReviews: 1 }),
            shell({ history: [{ at: 5, ok: true }] }),
            shell({ pending: pending() }),
            shell({ pending: pending({ holding: true }) }),
            shell({
                pending: pending({ configChanges: ["limits.maxBlocks"] }),
            }),
        ]) {
            expect(reloadStamp(changed)).not.toBe(base)
        }
        // A replaced pending reload to the same core with other config.
        expect(
            reloadStamp(shell({ pending: pending({ configChanges: ["a"] }) }))
        ).not.toBe(
            reloadStamp(shell({ pending: pending({ configChanges: ["b"] }) }))
        )
    })

    test("the page carries its token, API and core version, and the banners start hidden", () => {
        const html = renderDashboard({
            version: "x",
            records: [],
            shell: shell(),
            csrfToken: 'tok"<',
        })
        expect(html).toContain('data-csrf="tok&quot;&lt;"')
        expect(html).toContain(`data-api="${DASHBOARD_API}"`)
        expect(html).toContain('data-core-version="c2"')
        expect(html).toContain('id="stale-banner" class="banner" hidden')
        expect(html).toContain('id="framed-banner" class="banner err" hidden')
        expect(html).toContain('class="reload-panel"')
    })

    test("every action goes through send(), which adds the token, API and core version and refuses inside a frame", () => {
        const html = renderDashboard({ version: "x", records: [] })
        expect(html).not.toMatch(/fetch\("\/dashboard/)
        expect(html).toContain('"x-dashboard-csrf": PAGE.csrf')
        expect(html).toContain('"x-dashboard-api": PAGE.api')
        expect(html).toContain("var FRAMED = window.top !== window.self;")
        expect(html).toContain("if (FRAMED) lockFramed();")
        expect(html).toContain('send("POST", "/dashboard/reload", body)')
        expect(html).toContain("Running reviews finish on the old code.")
    })

    test("a new core shows the banner and stops section swaps; a new stamp refreshes", () => {
        const html = renderDashboard({ version: "x", records: [] })
        expect(html).toContain("version === PAGE.coreVersion")
        expect(html).toContain("if (stale) return;")
        expect(html).toContain(
            "if (refreshing) { refreshAgain = true; return; }"
        )
        // The stamp moves only once the refreshed page is shown.
        expect(html).toContain("if (shown !== null) lastStamp = shown;")
        expect(html).not.toContain("lastStamp = j.reloadStamp")
        expect(html).toContain("j.reloadStamp !== lastStamp")
        expect(html).toContain('e.target.id === "stale-reload"')
        // Identity is checked before the in-flight render can start a
        // refresh, and again on the fetched page before anything is
        // swapped in.
        expect(html.indexOf("isOtherCore(j.coreVersion);")).toBeLessThan(
            html.indexOf("renderInflight(j.inFlight);")
        )
        expect(html).toContain(
            'isOtherCore(doc.body && doc.body.getAttribute("data-core-version"))'
        )
    })

    test("the reload count is the controller's lifetime count, not the bounded history", () => {
        expect(
            renderVersions(
                shell({ appliedCount: 42, history: [{ at: 1, ok: true }] })
            )
        ).toContain("42 reloads")
    })

    test("the inline script still parses", () => {
        const html = renderDashboard({
            version: "x",
            records: [],
            shell: shell({ pending: pending() }),
        })
        const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        expect(scripts.length).toBeGreaterThan(0)
        for (const [, code] of scripts) {
            expect(() => new Function(code)).not.toThrow()
        }
    })
})

// Runs the page's inline script against a minimal fake DOM, driving the
// /inflight poll by hand.
describe("page script behaviour (fake DOM)", () => {
    const boot = ({ stamp = "S1", core = "c1", framed = false } = {}) => {
        const html = renderDashboard({ version: "x", records: [] })
        const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
            .map((m) => m[1])
            .join("\n")
        const elements = {}
        // Two action controls, as the page renders them: enabled.
        const controls = [{ disabled: false }, { disabled: false }]
        const el = (id) =>
            (elements[id] ??= {
                id,
                hidden: true,
                textContent: "",
                className: "",
                disabled: false,
            })
        const document = {
            body: {
                dataset: {
                    csrf: "T",
                    api: "1",
                    coreVersion: core,
                    reloadStamp: stamp,
                },
            },
            getElementById: (id) =>
                ["stale-banner", "stale-version", "framed-banner"].includes(id)
                    ? el(id)
                    : null,
            querySelector: () => null,
            querySelectorAll: (sel) =>
                sel === "main button, main select" ? controls : [],
            addEventListener: () => {},
        }
        const window = { addEventListener: () => {}, confirm: () => true }
        window.top = framed ? {} : window
        window.self = window
        const intervals = []
        const pages = []
        const fetchMock = jest.fn((url) => {
            if (url === "/inflight") return Promise.resolve(fetchMock.inflight)
            const next = pages.shift()
            return next instanceof Error
                ? Promise.reject(next)
                : Promise.resolve({ ok: true, text: async () => next })
        })
        class DOMParser {
            parseFromString(text) {
                const attrs = JSON.parse(text)
                return {
                    body: { getAttribute: (k) => attrs[k] ?? null },
                    querySelector: () => null,
                    getElementById: () => null,
                }
            }
        }
        new Function(
            "document",
            "window",
            "fetch",
            "DOMParser",
            "location",
            "history",
            "setInterval",
            "setTimeout",
            "clearTimeout",
            code
        )(
            document,
            window,
            fetchMock,
            DOMParser,
            { hash: "", pathname: "/", search: "", reload: jest.fn() },
            { replaceState: () => {} },
            (fn) => intervals.push(fn),
            () => 0,
            () => {}
        )
        const settle = () => new Promise((r) => setTimeout(r, 0))
        return {
            elements,
            controls,
            pages,
            fetchMock,
            poll: async (body) => {
                fetchMock.inflight = { ok: true, json: async () => body }
                intervals[1]()
                for (let i = 0; i < 6; i++) await settle()
            },
            pageFetches: () =>
                fetchMock.mock.calls.filter(([u]) => u === "/").length,
        }
    }
    const inflight = (over) => ({
        inFlight: [],
        coreVersion: "c1",
        reloadStamp: "S1",
        ...over,
    })

    test("a new stamp refreshes; a failed refresh is retried on the next poll; a shown one isn't repeated", async () => {
        const p = boot()
        await p.poll(inflight())
        expect(p.pageFetches()).toBe(0)
        p.pages.push(new Error("offline"))
        await p.poll(inflight({ reloadStamp: "S2" }))
        expect(p.pageFetches()).toBe(1)
        p.pages.push(
            JSON.stringify({
                "data-core-version": "c1",
                "data-reload-stamp": "S2",
            })
        )
        await p.poll(inflight({ reloadStamp: "S2" }))
        expect(p.pageFetches()).toBe(2)
        await p.poll(inflight({ reloadStamp: "S2" }))
        expect(p.pageFetches()).toBe(2)
    })

    test("another core shows the banner and never fetches its page", async () => {
        const p = boot()
        await p.poll(inflight({ coreVersion: "c2", reloadStamp: "S9" }))
        expect(p.elements["stale-banner"].hidden).toBe(false)
        expect(p.elements["stale-version"].textContent).toBe("c2")
        expect(p.pageFetches()).toBe(0)
    })

    test("a refreshed page from another core is not swapped in, and stops refreshing", async () => {
        const p = boot()
        p.pages.push(
            JSON.stringify({
                "data-core-version": "c2",
                "data-reload-stamp": "S2",
            })
        )
        await p.poll(inflight({ reloadStamp: "S2" }))
        expect(p.elements["stale-banner"].hidden).toBe(false)
        await p.poll(inflight({ reloadStamp: "S3" }))
        expect(p.pageFetches()).toBe(1)
    })

    test("inside a frame the banner shows and every action control is disabled", () => {
        const p = boot({ framed: true })
        expect(p.elements["framed-banner"].hidden).toBe(false)
        expect(p.controls.every((c) => c.disabled)).toBe(true)
        expect(boot().controls.every((c) => !c.disabled)).toBe(true)
    })
})

describe("exclusion expiry in the dashboard", () => {
    const HOUR = 60 * 60 * 1000
    const DAY = 24 * HOUR

    test("formatTimeLeft shows days and hours, hours, or under an hour", () => {
        expect(formatTimeLeft(2 * DAY + 5 * HOUR + 10)).toBe("2d 5h left")
        expect(formatTimeLeft(7 * HOUR)).toBe("7h left")
        expect(formatTimeLeft(HOUR - 1)).toBe("<1h left")
    })

    test("expired entries are hidden; live ones show their time left", () => {
        const now = 10 * DAY
        const html = renderDashboard({
            version: "x",
            now,
            contexts: [
                {
                    key: "/a|main",
                    repoRoot: "/a",
                    branch: "main",
                    exclusions: [
                        { file: "gone.js", message: "old", excludedAt: 0 },
                        {
                            file: "kept.js",
                            message: "new",
                            excludedAt: now - DAY,
                        },
                        { file: "x.js", message: "soon", expiresAt: now + 1 },
                    ],
                },
            ],
            records: [],
        })
        expect(html).toMatch(/id="exclusions-count" class="exc-count warn">2</)
        expect(html).not.toContain("gone.js")
        expect(html).toContain('<span class="exc-ttl">2d 0h left</span>')
        expect(html).toContain('<span class="exc-ttl">&lt;1h left</span>')
        expect(html).toContain("esc(ttlLabel(e, Date.now()))")
    })

    test("the client ttlLabel matches the server label for the same entries", () => {
        const html = renderDashboard({ version: "x", records: [] })
        const src = html.match(/function ttlLabel\(e, now\) \{[\s\S]*?\n {2}\}/)
        expect(src).not.toBeNull()
        const ttlLabel = new Function(`return ${src[0]}`)()
        const now = 10 * DAY
        const entries = [
            { excludedAt: now - DAY },
            { excludedAt: now - 3 * DAY + 5 * HOUR },
            { expiresAt: now + 30 * 60 * 1000 },
            { expiresAt: now + 3 * DAY, excludedAt: 0 },
            { expiresAt: Infinity, excludedAt: now },
            { expiresAt: NaN, excludedAt: now - 2 * DAY },
            { expiresAt: "soon", excludedAt: "now" },
            {},
            null,
        ]
        for (const e of entries) {
            expect(ttlLabel(e, now)).toBe(
                formatTimeLeft(exclusionExpiresAt(e) - now)
            )
        }
    })
})
