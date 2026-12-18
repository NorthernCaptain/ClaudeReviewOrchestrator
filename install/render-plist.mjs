#!/usr/bin/env node
/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

// Render the launchd plist by replacing the documented placeholder
// strings. This used to be a sed pipeline in install.sh, but sed's
// replacement syntax interprets `&` (matched text) and the delimiter
// character (e.g. `|`) inside the replacement string — which can
// silently corrupt the rendered plist when a path contains those bytes.
//
// Doing the substitution in JS via plain String.replaceAll is safe for
// any byte content. We also XML-escape the substituted value so a path
// containing `<` / `>` / `&` / `"` cannot break the surrounding
// <string>...</string> elements.
//
// Status output:
//   installed:<path>   — wrote new file
//   updated:<path>     — replaced an existing file (bytes differed)
//   unchanged:<path>   — bytes match what's already on disk

import {
    existsSync,
    readFileSync,
    realpathSync,
    renameSync,
    writeFileSync,
} from "node:fs"
import path from "node:path"

const PLACEHOLDERS = ["__NODE_BIN__", "__REPO_ROOT__", "__HOME__"]

// __GEMINI_ENV__ becomes a GEMINI_CLI_HOME entry only when install.sh
// wrote the reviewer's effort aliases to a gemini home other than HOME
// (values.__GEMINI_HOME__), else nothing. Set to HOME it would mislead
// gemini's launcher, which takes GEMINI_CLI_HOME for the .gemini folder
// itself when it looks for its memory setting.
const GEMINI_ENV = "__GEMINI_ENV__"
const FNOX_ARGS = "__FNOX_ARGS__"
const LAUNCH_PATH = "__LAUNCH_PATH__"
// The same folder however it is spelled (trailing slash, symlink).
const canonical = (p) => {
    try {
        return realpathSync(p)
    } catch {
        return path.resolve(p)
    }
}
const geminiEnv = (values) => {
    const home = values?.__GEMINI_HOME__
    if (!home || canonical(home) === canonical(values?.__HOME__ ?? "")) {
        return ""
    }
    return `
      <!-- The gemini CLI's home, where install.sh wrote the reviewer's
           effort aliases (GEMINI_CLI_HOME at install time). -->
      <key>GEMINI_CLI_HOME</key>
      <string>${xmlEscape(home)}</string>`
}

// XML escape per the spec for character data and attribute values.
// Apostrophe is not strictly required inside <string>...</string>, but
// escaping it costs nothing.
const xmlEscape = (s) =>
    String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;")

const launchPath = (values) => {
    const dirs = [
        path.dirname(values.__NODE_BIN__),
        path.join(values.__HOME__, ".local/bin"),
        path.join(values.__HOME__, "bin"),
        ...(values.__INSTALL_PATH__ ?? "").split(path.delimiter),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ].filter((dir) => path.isAbsolute(dir))
    return [...new Set(dirs)].join(path.delimiter)
}

const fnoxArgs = (values) => {
    const bin = values.__FNOX_BIN__
    const config = values.__FNOX_CONFIG__
    if (!bin && !config) return ""
    if (!bin || !config || !path.isAbsolute(bin) || !path.isAbsolute(config)) {
        throw new Error(
            "renderPlist: fnox binary and config must be absolute paths"
        )
    }
    const args = [bin, "-c", config, "exec", "--"]
    if (values.__CODEX_CHATGPT__ === "1") {
        args.push("/usr/bin/env", "-u", "OPENAI_API_KEY")
    }
    return args
        .map((arg) => `      <string>${xmlEscape(arg)}</string>\n`)
        .join("")
}

const writeAtomic = (filePath, content, mode = 0o644) => {
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, content, { mode })
    renameSync(tmp, filePath)
}

export const renderPlist = ({
    templatePath,
    destPath,
    values,
    readFile = readFileSync,
    existsFn = existsSync,
    writeAtomicFn = writeAtomic,
}) => {
    const template = readFile(templatePath, "utf8")
    let rendered = template.replaceAll(GEMINI_ENV, geminiEnv(values))
    for (const key of PLACEHOLDERS) {
        const v = values?.[key]
        if (typeof v !== "string" || v.length === 0) {
            throw new Error(`renderPlist: missing or empty value for ${key}`)
        }
        rendered = rendered.replaceAll(key, xmlEscape(v))
    }
    rendered = rendered.replaceAll(FNOX_ARGS, fnoxArgs(values))
    rendered = rendered.replaceAll(LAUNCH_PATH, xmlEscape(launchPath(values)))
    // Any placeholders left? That would mean the template referenced
    // something we don't know how to substitute.
    for (const key of [...PLACEHOLDERS, FNOX_ARGS, LAUNCH_PATH]) {
        if (rendered.includes(key)) {
            throw new Error(
                `renderPlist: placeholder ${key} still present after substitution`
            )
        }
    }

    const existed = existsFn(destPath)
    if (existed) {
        const current = readFile(destPath, "utf8")
        if (current === rendered) {
            return { action: "unchanged", path: destPath }
        }
    }
    writeAtomicFn(destPath, rendered)
    return { action: existed ? "updated" : "installed", path: destPath }
}

export const __test__ = { xmlEscape, PLACEHOLDERS, GEMINI_ENV }

/* istanbul ignore next */
const isDirectInvocation = () => {
    if (!process.argv[1]) return false
    if (!import.meta.url.startsWith("file:")) return false
    return import.meta.url.endsWith(path.basename(process.argv[1]))
}

/* istanbul ignore next */
if (isDirectInvocation()) {
    try {
        const [
            ,
            ,
            templatePath,
            destPath,
            nodeBin,
            repoRoot,
            home,
            gemini,
            installPath,
            fnoxBin,
            fnoxConfig,
            codexChatgpt,
        ] = process.argv
        if (!templatePath || !destPath || !nodeBin || !repoRoot || !home) {
            process.stderr.write(
                "usage: render-plist.mjs <template> <dest> <node-bin> <repo-root> <home> [gemini-home] [launch-path] [fnox-bin] [fnox-config] [codex-chatgpt]\n"
            )
            process.exit(1)
        }
        const r = renderPlist({
            templatePath,
            destPath,
            values: {
                __NODE_BIN__: nodeBin,
                __REPO_ROOT__: repoRoot,
                __HOME__: home,
                __GEMINI_HOME__: gemini,
                __INSTALL_PATH__: installPath,
                __FNOX_BIN__: fnoxBin,
                __FNOX_CONFIG__: fnoxConfig,
                __CODEX_CHATGPT__: codexChatgpt,
            },
        })
        process.stdout.write(`${r.action}:${r.path}\n`)
    } catch (err) {
        process.stderr.write(`error:${err.message}\n`)
        process.exit(1)
    }
}
