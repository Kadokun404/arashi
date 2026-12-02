/**
 * @import {PluginCtx, PluginType} from "#types/types.js"
 */

import { ownerManager } from "#manager/owner-manager.js"

function resolveTarget(ctx, rawArg) {
    const { m, contactStore } = ctx
    const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []

    // 1. Dari reply
    if (m.q?.sender) {
        const jid = m.q.sender
        const c = contactStore?.resolve?.(jid)
        const lid = jid.endsWith("@lid") ? jid : c?.lid
        const pn = jid.endsWith("@s.whatsapp.net") ? jid : c?.pn
        const name = c?.name || m.q?.pushName || undefined
        return { lid, pn, name }
    }

    // 2. Dari mention
    if (mentioned.length > 0) {
        const jid = mentioned[0]
        const c = contactStore?.resolve?.(jid)
        const lid = jid.endsWith("@lid") ? jid : c?.lid
        const pn = jid.endsWith("@s.whatsapp.net") ? jid : c?.pn
        const name = c?.name || undefined
        return { lid, pn, name }
    }

    const arg = (rawArg || "").trim()
    if (!arg) return null

    // 3. Dari nomor telepon (format angka murni atau berawalan +)
    const cleanNum = arg.replace(/[^0-9]/g, "")
    if (cleanNum.length >= 8 && cleanNum.length <= 16) {
        const c = contactStore?.resolve?.(cleanNum)
        const pn = `${cleanNum}@s.whatsapp.net`
        return {
            lid: c?.lid || undefined,
            pn: c?.pn || pn,
            name: c?.name || undefined
        }
    }

    // 4. Dari nama kontak di database
    const cByName = contactStore?.getByName?.(arg)
    if (cByName) {
        return {
            lid: cByName.lid,
            pn: cByName.pn,
            name: cByName.name
        }
    }

    return null
}

function renderOwnerList() {
    const { basePnArray, trustedList } = ownerManager.listOwner()

    let text = `〔 OWNER & TRUSTED 〕\n\n`
    text += `› Base Owner (${basePnArray.length})\n`
    for (const b of basePnArray) {
        text += `• ${b.replace("@s.whatsapp.net", "")}\n`
    }

    text += `\n› Trusted Users (${trustedList.length})\n`
    if (trustedList.length === 0) {
        text += `(belum ada trusted user)\n`
    } else {
        for (const t of trustedList) {
            const label = t.name || (t.pn ? t.pn.replace("@s.whatsapp.net", "") : t.lid?.replace("@lid", ""))
            const dateStr = t.addedAt ? ` • ${t.addedAt}` : ""
            const noteStr = t.note ? ` (${t.note})` : ""
            text += `${t.index}. ${label}${dateStr}${noteStr}\n`
        }
    }

    text += `\n› Ketik .user trust <tag/reply/nomor/nama> untuk tambah\n`
    text += `› Ketik .user untrust <tag/reply/nomor/nama/no-urut> untuk hapus`

    return text
}

/**
 * @param {PluginCtx} ctx
 */
async function run(ctx) {
    if (!ctx.isOwner) return
    const { m, command, text: rawText } = ctx
    const parts = (rawText || "").trim().split(/\s+/)
    let sub = ""
    let args = ""

    if (command === "trust") {
        sub = "trust"
        args = (rawText || "").trim()
    } else if (command === "untrust") {
        sub = "untrust"
        args = (rawText || "").trim()
    } else {
        sub = (parts[0] || "").toLowerCase()
        args = parts.slice(1).join(" ").trim()
    }

    // List handler
    if (!sub || sub === "list") {
        return await m.reply(renderOwnerList())
    }

    // Trust handler
    if (sub === "trust") {
        if (!args && !m.q?.sender) {
            return await m.reply(`eumm, mana orangnya? (._.)\n\ncontoh:\n• .user trust @tag\n• .user trust 628xxx\n• .user trust nama\n• reply chat lalu .user trust`)
        }

        const target = resolveTarget(ctx, args)
        if (!target || (!target.lid && !target.pn)) {
            return await m.reply(`kontak "${args}" ga ketemu di database ara do (._.)\ncoba pake nomor langsung atau @tag orangnya yaa`)
        }

        const addedBy = {
            lid: m.sender?.endsWith("@lid") ? m.sender : m.contact?.lid,
            pn: m.contact?.pn || (m.sender?.endsWith("@s.whatsapp.net") ? m.sender : undefined)
        }

        const result = await ownerManager.trust({
            lid: target.lid,
            pn: target.pn,
            name: target.name,
            addedBy
        })

        if (!result.ok) {
            return await m.reply(`❌ ${result.message}`)
        }

        return await m.reply(`✅ ${result.message} ✨`)
    }

    // Untrust handler
    if (sub === "untrust") {
        if (!args && !m.q?.sender) {
            return await m.reply(`siapa yang mau dicabut aksesnya do? (._.)\n\ncontoh:\n• .user untrust @tag\n• .user untrust 628xxx\n• .user untrust nama\n• .user untrust 1 (nomor urut list)`)
        }

        // Cek jika input adalah nomor index urut list
        const numIdx = parseInt(args, 10)
        if (!isNaN(numIdx) && numIdx > 0 && !args.startsWith("62") && !args.startsWith("08")) {
            const { trustedList } = ownerManager.listOwner()
            const match = trustedList.find(t => t.index === numIdx)
            if (match) {
                const res = await ownerManager.untrust({ lid: match.lid, pn: match.pn, name: match.name })
                return await m.reply(res.ok ? `✅ ${res.message}` : `❌ ${res.message}`)
            }
        }

        const target = resolveTarget(ctx, args)
        const res = await ownerManager.untrust({
            lid: target?.lid,
            pn: target?.pn,
            name: target?.name || args
        })

        return await m.reply(res.ok ? `✅ ${res.message}` : `❌ ${res.message}`)
    }

    return await m.reply(renderOwnerList())
}

/**
 * @type {PluginType}
 */
const plugin = {
    run,
    name: "user",
    commands: ["user", "trust", "untrust"],
    categories: ["owner"],
    description: "manajemen trusted user dan owner bot"
}

plugin.meta = {
    filename: "user.js",
    version: "1.0.0",
    author: "Kado x Arashi",
    note: "plugin manajemen owner dan trusted user dengan fitur trust, untrust, dan list",
    path: "owner"
}

plugin.config = {
    ownerOnly: true
}

export default plugin
