/**
 * @import {PluginCtx, PluginType} from "../../types/types.js"
 */
import { jidDecode } from "baileys"
import { selectiveManager } from "#manager/selective-manager.js"
import { contactStore } from "#store/contact-store.js"

const TO_FLAG = /(?:^|\s)--(?:to|user)(?=\s|$)/i
const SEPARATOR = /[\s,]+/

const userOf = (jid) => {
    if (!jid || typeof jid !== "string") return ""
    const decoded = jidDecode(jid)
    return decoded?.user || jid.split("@")[0].split(":")[0]
}

const splitFirst = (str) => {
    const trimmed = String(str || "").trim()
    if (!trimmed) return { first: "", rest: "" }
    const idx = trimmed.search(/\s/)
    if (idx === -1) return { first: trimmed, rest: "" }
    return { first: trimmed.slice(0, idx), rest: trimmed.slice(idx + 1).trim() }
}

const buildUsage = (jid) =>
    [
        "Selective Mode",
        `Status: ${selectiveManager.isActive(jid) ? "On" : "Off"}`,
        `All groups: ${selectiveManager.isGlobalActive ? "On" : "Off"}`,
        "",
        "Usage",
        "selective --on | --off [--all]",
        "selective --only --set <cmd, cmd> [--to <number | @mention | reply>]",
        "selective --only --del <cmd, cmd> [--to <number | @mention | reply>]",
        "selective --only --list"
    ].join("\n")

const ONLY_USAGE = [
    "Usage",
    "selective --only --set <cmd, cmd>",
    "selective --only --set <cmd, cmd> --to <number | @mention>",
    "selective --only --set <cmd, cmd> --to (reply a user)",
    "selective --only --del <cmd, cmd> [--to ...]",
    "selective --only --list"
].join("\n")

function resolvePluginNames(value, pluginManager) {
    const commands = String(value || "").split(SEPARATOR).filter(Boolean)
    const names = new Set()
    const missing = []

    for (const cmd of commands) {
        const key = cmd.toLowerCase()
        const plugin = pluginManager.pluginMap.get(key)
        if (plugin?.name) {
            names.add(plugin.name)
        } else {
            missing.push(cmd)
        }
    }

    return { names: [...names], missing, empty: !commands.length }
}

function resolveTargetIds(text, m) {
    const ids = new Set()
    const invalid = []

    for (const token of String(text || "").split(SEPARATOR).filter(Boolean)) {
        const id = userOf(token.replace(/^[@+]/, ""))
        if (/^\d+$/.test(id)) ids.add(id)
        else invalid.push(token)
    }

    const replied = userOf(m.q?.key?.participant || m.q?.sender)
    if (replied && /^\d+$/.test(replied)) ids.add(replied)

    return { ids: [...ids], invalid }
}

function formatList() {
    const onlyList = selectiveManager.onlyList
    const targetList = selectiveManager.targetList

    const labelOf = (id) => {
        const contact = contactStore?.getContactByPn?.(`${id}@s.whatsapp.net`) || contactStore?.getContactByLid?.(`${id}@lid`)
        const name = contact?.name || contact?.notify
        return name ? `${name} (@${id})` : `@${id}`
    }

    const only = onlyList.length
        ? onlyList.map((name, i) => `  ${i + 1}. ${name}`).join("\n")
        : "  -"

    const targets = targetList.length
        ? targetList
            .map(([name, ids]) => [`  ${name}`, ...ids.map((id) => `    - ${labelOf(id)}`)].join("\n"))
            .join("\n\n")
        : "  -"

    return [
        `Selective Only (${onlyList.length})`,
        only,
        "",
        `Selective Targets (${targetList.length})`,
        targets
    ].join("\n")
}

/**
 * @param {PluginCtx} ctx
 */
async function run(ctx) {
    if (!ctx.isOwner) return
    const { m, jid, text, pluginManager } = ctx
    const { first, rest } = splitFirst(text)
    const flag = first.toLowerCase()

    if (flag === "--on" || flag === "--off") {
        const isAll = rest.toLowerCase() === "--all"
        const res = flag === "--on"
            ? (isAll ? selectiveManager.enableAll() : selectiveManager.enable(jid))
            : (isAll ? selectiveManager.disableAll() : selectiveManager.disable(jid))
        return await m.reply(res.data ?? res.error)
    }

    if (flag === "--only") {
        const { first: sub, rest: value } = splitFirst(rest)
        const subFlag = sub.toLowerCase()

        if (subFlag === "--list") {
            return await m.reply(formatList())
        }

        if (subFlag === "--set" || subFlag === "--del") {
            const isSet = subFlag === "--set"
            const match = TO_FLAG.exec(value)
            const cmdPart = match ? value.slice(0, match.index) : value
            const { names, missing, empty } = resolvePluginNames(cmdPart, pluginManager)

            if (empty) return await m.reply(ONLY_USAGE)
            if (missing.length) return await m.reply(`Command not found: ${missing.join(", ")}.`)

            if (!match) {
                const res = isSet
                    ? selectiveManager.setOnly(names)
                    : selectiveManager.deleteOnly(names)
                return await m.reply(res.data ?? res.error)
            }

            const targetPart = value.slice(match.index + match[0].length)
            const { ids, invalid } = resolveTargetIds(targetPart, m)

            if (invalid.length) return await m.reply(`Invalid target: ${invalid.join(", ")}.`)
            if (!ids.length) return await m.reply("Reply to a user or provide numbers/@mentions after --to.")

            const res = isSet
                ? selectiveManager.setTargets(names, ids)
                : selectiveManager.deleteTargets(names, ids)
            return await m.reply(res.data ?? res.error)
        }

        return await m.reply(ONLY_USAGE)
    }

    return await m.reply(buildUsage(jid))
}

/**
 * @type {PluginType}
 */
const plugin = {
    run,
    name: "selective",
    commands: ["selective"],
    categories: ["owner"],
    description: "Send group bot responses selectively only to command sender or specified targets",
    config: {
        bypassPrefix: true
    }
}

plugin.meta = {
    filename: "selective.js",
    version: "1.0.0",
    author: "Arashi (ported from zabo)",
    note: "Selective group message visibility manager",
    path: "owner"
}

export default plugin
