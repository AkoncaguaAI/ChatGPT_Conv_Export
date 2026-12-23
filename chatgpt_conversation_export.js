/**
 * ChatGPT Workspace Exporter (ZIP edition)
 *
 * Bulk exports all conversations from ChatGPT, including Team/Business workspaces
 * where OpenAI doesn't provide a native export option.
 *
 * Exports regular, archived and project conversations.
 *
 * Output: one .zip file (or several _partN.zip files for very large exports; extract
 * them all into the same folder) containing
 *   chatgpt-export-YYYY-MM-DD/
 *     index.html                - table of contents linking every conversation
 *     export_summary.json       - export metadata, errors, attachment references
 *     <date>_<title>_<id>/      - one folder per conversation:
 *       conversation.html       - readable transcript, opens in any browser
 *       conversation.md         - the same transcript as Markdown
 *       conversation.json       - full raw API response
 *       files/...               - uploaded files and generated images
 *
 * The ZIP is built in pure JavaScript, so it works even
 * though chatgpt.com's Content-Security-Policy blocks loading scripts from CDNs.
 *
 * Usage: Run in the browser console while logged into chatgpt.com
 *
 * Based on https://github.com/hoya98/chatgpt-export (MIT License)
 */

(async function ChatGPTExport() {
  'use strict';

  const CONFIG = {
    // How many conversations to export (most recent first). Set to 0 to export everything.
    MAX_CONVERSATIONS: 0,
    // Download uploaded files and generated images into the ZIP. Set to false for text only.
    DOWNLOAD_ATTACHMENTS: true,
    // Skip any single file bigger than this (in MB).
    MAX_ATTACHMENT_MB: 200,
    // Save the ZIP and start a new one once it grows past this (in MB).
    MAX_ZIP_PART_MB: 1000,
    DELAY_BETWEEN_ATTACHMENTS: 500,
    BASE_URL: 'https://chatgpt.com/backend-api',
    SESSION_URL: 'https://chatgpt.com/api/auth/session',
    PAGE_SIZE: 100,
    DELAY_BETWEEN_FETCHES: 800,
    DELAY_BETWEEN_PAGES: 300,
    MAX_RETRIES: 8,
    INITIAL_BACKOFF: 500,
    MAX_BACKOFF: 60000,
    MAX_TITLE_IN_FILENAME: 60,
  };

  // ── Helpers ──────────────────────────────────────────────

  function log(msg) {
    console.log(`[ChatGPT Export] ${msg}`);
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function getAccessToken() {
    const resp = await fetch(CONFIG.SESSION_URL, { credentials: 'include' });
    if (!resp.ok) throw new Error('Failed to get session. Are you logged in?');
    const data = await resp.json();
    if (!data.accessToken) throw new Error('No access token in session response.');
    return data.accessToken;
  }

  function getWorkspaceAccountId() {
    const cookie = document.cookie
      .split(';')
      .find(c => c.trim().startsWith('_account='));
    return cookie ? cookie.split('=')[1].trim() : null;
  }

  function buildHeaders(token, accountId) {
    const headers = {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
    };
    if (accountId) {
      headers['Chatgpt-Account-Id'] = accountId;
    }
    return headers;
  }

  async function fetchWithRetry(url, headers, retries) {
    retries = retries || CONFIG.MAX_RETRIES;
    let delay = CONFIG.INITIAL_BACKOFF;
    for (let i = 0; i < retries; i++) {
      const resp = await fetch(url, { headers: headers, credentials: 'include' });
      if (resp.ok) return resp;
      if (resp.status === 429) {
        const retryAfter = resp.headers.get('retry-after');
        const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : delay;
        log('Rate limited. Waiting ' + waitMs + 'ms (retry ' + (i + 1) + '/' + retries + ')');
        await sleep(waitMs);
        delay = Math.min(delay * 2, CONFIG.MAX_BACKOFF);
      } else {
        throw new Error('HTTP ' + resp.status + ': ' + resp.statusText);
      }
    }
    throw new Error('Failed after ' + retries + ' retries for ' + url);
  }

  // max: stop once this many are listed (0 or less = no limit)
  async function listConversations(headers, archived, max) {
    const items = [];
    let offset = 0;
    while (true) {
      const pageSize = max > 0 ? Math.min(CONFIG.PAGE_SIZE, max - items.length) : CONFIG.PAGE_SIZE;
      const url = CONFIG.BASE_URL + '/conversations?offset=' + offset + '&limit=' + pageSize +
        (archived ? '&is_archived=true' : '');
      const resp = await fetchWithRetry(url, headers);
      const data = await resp.json();
      const page = (data && data.items) || [];
      items.push(...page);
      log('Listed ' + items.length + (archived ? ' archived' : '') + ' conversations...');
      // Only an empty page means the end: the server may return fewer items than requested.
      if (page.length === 0) break;
      if (max > 0 && items.length >= max) break;
      offset += page.length;
      await sleep(CONFIG.DELAY_BETWEEN_PAGES);
    }
    return items;
  }

  // Follows a cursor-paginated endpoint until there are no more pages.
  async function listByCursor(path, firstCursor, headers) {
    const items = [];
    let cursor = firstCursor;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const url = CONFIG.BASE_URL + path + (cursor === null ? '' : sep + 'cursor=' + encodeURIComponent(cursor));
      const data = await (await fetchWithRetry(url, headers)).json();
      items.push(...((data && data.items) || []));
      cursor = (data && data.cursor) || null;
      await sleep(CONFIG.DELAY_BETWEEN_PAGES);
    } while (cursor !== null);
    return items;
  }

  // Conversations inside Projects are not part of the regular conversation list.
  // Failures are added to errors so an incomplete export is never silent.
  async function listProjectConversations(headers, errors) {
    const items = [];
    let projects;
    try {
      projects = await listByCursor('/gizmos/snorlax/sidebar?conversations_per_gizmo=0', null, headers);
    } catch (err) {
      log('ERROR: could not list projects - ' + err.message);
      errors.push({ id: null, title: 'Project list', error: err.message });
      return items;
    }
    for (const p of projects) {
      const project = (p.gizmo && p.gizmo.gizmo) || p.gizmo || {};
      const name = (project.display && project.display.name) || project.id;
      try {
        const convs = await listByCursor('/gizmos/' + project.id + '/conversations', '0', headers);
        items.push(...convs);
        log('Listed ' + convs.length + ' conversations in project "' + name + '"');
      } catch (err) {
        log('ERROR: could not list project "' + name + '" - ' + err.message);
        errors.push({ id: project.id, title: 'Project: ' + name, error: err.message });
      }
    }
    return items;
  }

  // ── Attachments ──────────────────────────────────────────

  // Finds every file referenced in a conversation (uploads + generated images).
  // Returns Map: fileId -> { id, name, isImage, scheme }
  function collectFileRefs(mapping) {
    const refs = new Map();
    for (const key of Object.keys(mapping || {})) {
      const msg = mapping[key] && mapping[key].message;
      if (!msg) continue;
      const atts = (msg.metadata && msg.metadata.attachments) || [];
      for (const att of atts) {
        if (!att || !att.id) continue;
        const prev = refs.get(att.id) || {};
        refs.set(att.id, {
          id: att.id,
          name: att.name || prev.name || null,
          isImage: prev.isImage || String(att.mime_type || att.mimeType || '').startsWith('image/'),
          scheme: prev.scheme || 'file-service',
        });
      }
      const parts = (msg.content && msg.content.parts) || [];
      for (const part of parts) {
        if (!part || typeof part !== 'object' || typeof part.asset_pointer !== 'string') continue;
        const m = part.asset_pointer.match(/^([a-z-]+):\/\/(.+)$/);
        if (!m) continue;
        const prev = refs.get(m[2]) || {};
        refs.set(m[2], {
          id: m[2],
          name: prev.name || null,
          isImage: prev.isImage || part.content_type === 'image_asset_pointer',
          scheme: m[1],
        });
      }
    }
    return refs;
  }

  function pointerToId(ptr) {
    const m = String(ptr || '').match(/^[a-z-]+:\/\/(.+)$/);
    return m ? m[1] : ptr;
  }

  const MIME_EXT = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
    'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv', 'application/json': '.json',
    'text/markdown': '.md', 'application/zip': '.zip',
  };

  function safeAttachmentName(name, fallbackId, contentType) {
    let n = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
    if (!n) n = fallbackId;
    if (!/\.[A-Za-z0-9]{1,6}$/.test(n)) {
      const ext = MIME_EXT[String(contentType || '').split(';')[0].trim()];
      if (ext) n += ext;
    }
    if (n.length > 100) {
      const dot = n.lastIndexOf('.');
      const ext = dot > 0 && n.length - dot <= 7 ? n.slice(dot) : '';
      n = n.slice(0, 100 - ext.length) + ext;
    }
    return n;
  }

  // Asks ChatGPT for a temporary download link for a file.
  // Two endpoints exist: an older one for "file-service://" files and a newer one for "sediment://".
  async function getDownloadInfo(ref, conversationId, headers) {
    const id = encodeURIComponent(ref.id);
    const older = CONFIG.BASE_URL + '/files/' + id + '/download';
    const newer = CONFIG.BASE_URL + '/files/download/' + id +
      '?conversation_id=' + encodeURIComponent(conversationId) + '&inline=false';
    const urls = ref.scheme === 'sediment' ? [newer, older] : [older, newer];
    let firstErr = null; // the preferred endpoint's error is the most useful one to report
    for (const url of urls) {
      try {
        const resp = await fetchWithRetry(url, headers);
        const info = await resp.json();
        if (info && info.download_url) return info;
        firstErr = firstErr || new Error((info && (info.error_message || info.error_code || info.status)) || 'No download link returned');
      } catch (e) {
        firstErr = firstErr || e;
      }
    }
    throw firstErr || new Error('Download failed');
  }

  async function downloadAttachment(ref, conversationId, headers) {
    const info = await getDownloadInfo(ref, conversationId, headers);
    const url = new URL(info.download_url, 'https://chatgpt.com');
    // Only send login headers to chatgpt.com itself, never to another host.
    const resp = url.origin === 'https://chatgpt.com'
      ? await fetchWithRetry(url.href, headers)
      : await fetch(url.href);
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' downloading file');

    const maxBytes = CONFIG.MAX_ATTACHMENT_MB * 1024 * 1024;
    const declared = parseInt(resp.headers.get('content-length') || '0', 10);
    if (declared > maxBytes) throw new Error('Skipped: larger than ' + CONFIG.MAX_ATTACHMENT_MB + ' MB');
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error('Skipped: larger than ' + CONFIG.MAX_ATTACHMENT_MB + ' MB');

    const contentType = resp.headers.get('content-type') || '';
    return {
      bytes,
      contentType,
      name: safeAttachmentName(ref.name || info.file_name, ref.id, contentType),
    };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 600000);
  }

  // ── Formatting helpers ───────────────────────────────────

  function toDate(t) {
    if (t === null || t === undefined || t === '') return null;
    const d = typeof t === 'number' ? new Date(t * 1000) : new Date(t);
    return isNaN(d.getTime()) ? null : d;
  }

  function fmtTime(t) {
    const d = toDate(t);
    return d ? d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '';
  }

  function sanitizeFilename(s) {
    return String(s || 'Untitled')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, '_')
      .replace(/^[.\s_]+|[.\s_]+$/g, '')
      .slice(0, CONFIG.MAX_TITLE_IN_FILENAME) || 'Untitled';
  }

  function baseNameFor(conv) {
    const d = toDate(conv.create_time);
    const datePart = d ? d.toISOString().slice(0, 10) : 'undated';
    const idPart = String(conv.id || '').slice(0, 8);
    return datePart + '_' + sanitizeFilename(conv.title) + '_' + idPart;
  }

  // Returns the messages on the currently selected branch, oldest first.
  function getOrderedMessages(convData) {
    const mapping = (convData && convData.mapping) || {};
    const chain = [];
    let nodeId = convData && convData.current_node;

    if (nodeId && mapping[nodeId]) {
      const seen = new Set();
      while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
        seen.add(nodeId);
        chain.push(mapping[nodeId]);
        nodeId = mapping[nodeId].parent;
      }
      chain.reverse();
    } else {
      // Fallback: start at the root and follow the last child at each step.
      let node = Object.values(mapping).find(n => !n.parent);
      const seen = new Set();
      while (node && !seen.has(node.id)) {
        seen.add(node.id);
        chain.push(node);
        const kids = node.children || [];
        node = kids.length ? mapping[kids[kids.length - 1]] : null;
      }
    }
    return chain.map(n => n.message).filter(Boolean);
  }

  // links: Map fileId -> { path, name, isImage } for files saved in the ZIP
  function partToText(part, links) {
    if (part === null || part === undefined) return '';
    if (typeof part === 'string') return part;
    if (typeof part === 'object') {
      if (part.asset_pointer) {
        const isImage = part.content_type === 'image_asset_pointer';
        const link = links && links.get(pointerToId(part.asset_pointer));
        if (link) return (isImage || link.isImage ? '!' : '') + '[' + link.name + '](' + link.path + ')';
        return '*[' + (isImage ? 'Image' : 'File') + ': ' + part.asset_pointer + ' (not downloaded)]*';
      }
      if (typeof part.text === 'string') return part.text;
    }
    return '';
  }

  function messageToMarkdown(msg, links) {
    const c = msg.content || {};
    const partsText = () => (c.parts || []).map(p => partToText(p, links)).filter(Boolean).join('\n\n');
    switch (c.content_type) {
      case 'text':
      case 'multimodal_text':
        return partsText();
      case 'code':
        return '```' + (c.language && c.language !== 'unknown' ? c.language : '') + '\n' + (c.text || '') + '\n```';
      case 'execution_output':
        return '```\n' + (c.text || '') + '\n```';
      case 'tether_quote':
        return '> **' + (c.title || c.url || 'Quote') + '**\n>\n' +
          String(c.text || '').split('\n').map(l => '> ' + l).join('\n');
      case 'tether_browsing_display':
        return c.result || '';
      case 'thoughts': {
        const t = (c.thoughts || []).map(x => (x.summary ? '**' + x.summary + '**\n' : '') + (x.content || '')).join('\n\n');
        return t ? '<details><summary>Thinking</summary>\n\n' + t + '\n\n</details>' : '';
      }
      case 'reasoning_recap':
        return c.content ? '*' + c.content + '*' : '';
      default:
        if (Array.isArray(c.parts)) return partsText();
        if (typeof c.text === 'string') return c.text;
        return '';
    }
  }

  function roleLabel(msg) {
    const role = msg.author && msg.author.role;
    if (role === 'user') return 'User';
    if (role === 'assistant') return 'ChatGPT';
    if (role === 'tool') return 'Tool' + (msg.author.name ? ' (' + msg.author.name + ')' : '');
    return role || 'Unknown';
  }

  function conversationToMarkdown(entry, links) {
    const data = entry.conversation || {};
    const lines = [];
    lines.push('# ' + (entry.title || data.title || 'Untitled'));
    lines.push('');
    lines.push('- **Conversation ID:** `' + entry.id + '`');
    if (entry.create_time) lines.push('- **Created:** ' + fmtTime(entry.create_time));
    if (entry.update_time) lines.push('- **Updated:** ' + fmtTime(entry.update_time));
    if (data.default_model_slug) lines.push('- **Model:** ' + data.default_model_slug);
    if (entry.is_archived) lines.push('- **Archived:** yes');
    lines.push('');
    lines.push('---');
    lines.push('');

    for (const msg of getOrderedMessages(data)) {
      const role = msg.author && msg.author.role;
      if (role === 'system') continue;
      if (msg.metadata && msg.metadata.is_visually_hidden_from_conversation) continue;

      const body = messageToMarkdown(msg, links).trim();
      const atts = (msg.metadata && msg.metadata.attachments) || [];
      if (!body && atts.length === 0) continue;

      const when = fmtTime(msg.create_time);
      lines.push('## ' + roleLabel(msg) + (when ? '  \n<sub>' + when + '</sub>' : ''));
      lines.push('');
      if (body) {
        lines.push(body);
        lines.push('');
      }
      if (atts.length) {
        lines.push('**Attachments:**');
        for (const a of atts) {
          const link = links && a.id && links.get(a.id);
          lines.push(link
            ? '- [' + link.name + '](' + link.path + ')'
            : '- ' + (a.name || a.id) + (a.id ? ' (`' + a.id + '`, not downloaded)' : ''));
        }
        lines.push('');
      }
    }
    return lines.join('\n');
  }

  // ── HTML transcript ──────────────────────────────────────

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Markdown library, embedded because chatgpt.com blocks loading it from a CDN.
  const marked = (function () {
    const exports = {}, module = {};
/**
 * marked v12.0.2 - a markdown parser
 * Copyright (c) 2011-2024, Christopher Jeffrey. (MIT Licensed)
 * https://github.com/markedjs/marked
 */
!function(e,t){"object"==typeof exports&&"undefined"!=typeof module?t(exports):"function"==typeof define&&define.amd?define(["exports"],t):t((e="undefined"!=typeof globalThis?globalThis:e||self).marked={})}(this,(function(e){"use strict";function t(){return{async:!1,breaks:!1,extensions:null,gfm:!0,hooks:null,pedantic:!1,renderer:null,silent:!1,tokenizer:null,walkTokens:null}}function n(t){e.defaults=t}e.defaults={async:!1,breaks:!1,extensions:null,gfm:!0,hooks:null,pedantic:!1,renderer:null,silent:!1,tokenizer:null,walkTokens:null};const s=/[&<>"']/,r=new RegExp(s.source,"g"),i=/[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/,l=new RegExp(i.source,"g"),o={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"},a=e=>o[e];function c(e,t){if(t){if(s.test(e))return e.replace(r,a)}else if(i.test(e))return e.replace(l,a);return e}const h=/&(#(?:\d+)|(?:#x[0-9A-Fa-f]+)|(?:\w+));?/gi;function p(e){return e.replace(h,((e,t)=>"colon"===(t=t.toLowerCase())?":":"#"===t.charAt(0)?"x"===t.charAt(1)?String.fromCharCode(parseInt(t.substring(2),16)):String.fromCharCode(+t.substring(1)):""))}const u=/(^|[^\[])\^/g;function k(e,t){let n="string"==typeof e?e:e.source;t=t||"";const s={replace:(e,t)=>{let r="string"==typeof t?t:t.source;return r=r.replace(u,"$1"),n=n.replace(e,r),s},getRegex:()=>new RegExp(n,t)};return s}function g(e){try{e=encodeURI(e).replace(/%25/g,"%")}catch(e){return null}return e}const f={exec:()=>null};function d(e,t){const n=e.replace(/\|/g,((e,t,n)=>{let s=!1,r=t;for(;--r>=0&&"\\"===n[r];)s=!s;return s?"|":" |"})).split(/ \|/);let s=0;if(n[0].trim()||n.shift(),n.length>0&&!n[n.length-1].trim()&&n.pop(),t)if(n.length>t)n.splice(t);else for(;n.length<t;)n.push("");for(;s<n.length;s++)n[s]=n[s].trim().replace(/\\\|/g,"|");return n}function x(e,t,n){const s=e.length;if(0===s)return"";let r=0;for(;r<s;){const i=e.charAt(s-r-1);if(i!==t||n){if(i===t||!n)break;r++}else r++}return e.slice(0,s-r)}function b(e,t,n,s){const r=t.href,i=t.title?c(t.title):null,l=e[1].replace(/\\([\[\]])/g,"$1");if("!"!==e[0].charAt(0)){s.state.inLink=!0;const e={type:"link",raw:n,href:r,title:i,text:l,tokens:s.inlineTokens(l)};return s.state.inLink=!1,e}return{type:"image",raw:n,href:r,title:i,text:c(l)}}class w{options;rules;lexer;constructor(t){this.options=t||e.defaults}space(e){const t=this.rules.block.newline.exec(e);if(t&&t[0].length>0)return{type:"space",raw:t[0]}}code(e){const t=this.rules.block.code.exec(e);if(t){const e=t[0].replace(/^ {1,4}/gm,"");return{type:"code",raw:t[0],codeBlockStyle:"indented",text:this.options.pedantic?e:x(e,"\n")}}}fences(e){const t=this.rules.block.fences.exec(e);if(t){const e=t[0],n=function(e,t){const n=e.match(/^(\s+)(?:```)/);if(null===n)return t;const s=n[1];return t.split("\n").map((e=>{const t=e.match(/^\s+/);if(null===t)return e;const[n]=t;return n.length>=s.length?e.slice(s.length):e})).join("\n")}(e,t[3]||"");return{type:"code",raw:e,lang:t[2]?t[2].trim().replace(this.rules.inline.anyPunctuation,"$1"):t[2],text:n}}}heading(e){const t=this.rules.block.heading.exec(e);if(t){let e=t[2].trim();if(/#$/.test(e)){const t=x(e,"#");this.options.pedantic?e=t.trim():t&&!/ $/.test(t)||(e=t.trim())}return{type:"heading",raw:t[0],depth:t[1].length,text:e,tokens:this.lexer.inline(e)}}}hr(e){const t=this.rules.block.hr.exec(e);if(t)return{type:"hr",raw:t[0]}}blockquote(e){const t=this.rules.block.blockquote.exec(e);if(t){let e=t[0].replace(/\n {0,3}((?:=+|-+) *)(?=\n|$)/g,"\n    $1");e=x(e.replace(/^ *>[ \t]?/gm,""),"\n");const n=this.lexer.state.top;this.lexer.state.top=!0;const s=this.lexer.blockTokens(e);return this.lexer.state.top=n,{type:"blockquote",raw:t[0],tokens:s,text:e}}}list(e){let t=this.rules.block.list.exec(e);if(t){let n=t[1].trim();const s=n.length>1,r={type:"list",raw:"",ordered:s,start:s?+n.slice(0,-1):"",loose:!1,items:[]};n=s?`\\d{1,9}\\${n.slice(-1)}`:`\\${n}`,this.options.pedantic&&(n=s?n:"[*+-]");const i=new RegExp(`^( {0,3}${n})((?:[\t ][^\\n]*)?(?:\\n|$))`);let l="",o="",a=!1;for(;e;){let n=!1;if(!(t=i.exec(e)))break;if(this.rules.block.hr.test(e))break;l=t[0],e=e.substring(l.length);let s=t[2].split("\n",1)[0].replace(/^\t+/,(e=>" ".repeat(3*e.length))),c=e.split("\n",1)[0],h=0;this.options.pedantic?(h=2,o=s.trimStart()):(h=t[2].search(/[^ ]/),h=h>4?1:h,o=s.slice(h),h+=t[1].length);let p=!1;if(!s&&/^ *$/.test(c)&&(l+=c+"\n",e=e.substring(c.length+1),n=!0),!n){const t=new RegExp(`^ {0,${Math.min(3,h-1)}}(?:[*+-]|\\d{1,9}[.)])((?:[ \t][^\\n]*)?(?:\\n|$))`),n=new RegExp(`^ {0,${Math.min(3,h-1)}}((?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})(?:\\n+|$)`),r=new RegExp(`^ {0,${Math.min(3,h-1)}}(?:\`\`\`|~~~)`),i=new RegExp(`^ {0,${Math.min(3,h-1)}}#`);for(;e;){const a=e.split("\n",1)[0];if(c=a,this.options.pedantic&&(c=c.replace(/^ {1,4}(?=( {4})*[^ ])/g,"  ")),r.test(c))break;if(i.test(c))break;if(t.test(c))break;if(n.test(e))break;if(c.search(/[^ ]/)>=h||!c.trim())o+="\n"+c.slice(h);else{if(p)break;if(s.search(/[^ ]/)>=4)break;if(r.test(s))break;if(i.test(s))break;if(n.test(s))break;o+="\n"+c}p||c.trim()||(p=!0),l+=a+"\n",e=e.substring(a.length+1),s=c.slice(h)}}r.loose||(a?r.loose=!0:/\n *\n *$/.test(l)&&(a=!0));let u,k=null;this.options.gfm&&(k=/^\[[ xX]\] /.exec(o),k&&(u="[ ] "!==k[0],o=o.replace(/^\[[ xX]\] +/,""))),r.items.push({type:"list_item",raw:l,task:!!k,checked:u,loose:!1,text:o,tokens:[]}),r.raw+=l}r.items[r.items.length-1].raw=l.trimEnd(),r.items[r.items.length-1].text=o.trimEnd(),r.raw=r.raw.trimEnd();for(let e=0;e<r.items.length;e++)if(this.lexer.state.top=!1,r.items[e].tokens=this.lexer.blockTokens(r.items[e].text,[]),!r.loose){const t=r.items[e].tokens.filter((e=>"space"===e.type)),n=t.length>0&&t.some((e=>/\n.*\n/.test(e.raw)));r.loose=n}if(r.loose)for(let e=0;e<r.items.length;e++)r.items[e].loose=!0;return r}}html(e){const t=this.rules.block.html.exec(e);if(t){return{type:"html",block:!0,raw:t[0],pre:"pre"===t[1]||"script"===t[1]||"style"===t[1],text:t[0]}}}def(e){const t=this.rules.block.def.exec(e);if(t){const e=t[1].toLowerCase().replace(/\s+/g," "),n=t[2]?t[2].replace(/^<(.*)>$/,"$1").replace(this.rules.inline.anyPunctuation,"$1"):"",s=t[3]?t[3].substring(1,t[3].length-1).replace(this.rules.inline.anyPunctuation,"$1"):t[3];return{type:"def",tag:e,raw:t[0],href:n,title:s}}}table(e){const t=this.rules.block.table.exec(e);if(!t)return;if(!/[:|]/.test(t[2]))return;const n=d(t[1]),s=t[2].replace(/^\||\| *$/g,"").split("|"),r=t[3]&&t[3].trim()?t[3].replace(/\n[ \t]*$/,"").split("\n"):[],i={type:"table",raw:t[0],header:[],align:[],rows:[]};if(n.length===s.length){for(const e of s)/^ *-+: *$/.test(e)?i.align.push("right"):/^ *:-+: *$/.test(e)?i.align.push("center"):/^ *:-+ *$/.test(e)?i.align.push("left"):i.align.push(null);for(const e of n)i.header.push({text:e,tokens:this.lexer.inline(e)});for(const e of r)i.rows.push(d(e,i.header.length).map((e=>({text:e,tokens:this.lexer.inline(e)}))));return i}}lheading(e){const t=this.rules.block.lheading.exec(e);if(t)return{type:"heading",raw:t[0],depth:"="===t[2].charAt(0)?1:2,text:t[1],tokens:this.lexer.inline(t[1])}}paragraph(e){const t=this.rules.block.paragraph.exec(e);if(t){const e="\n"===t[1].charAt(t[1].length-1)?t[1].slice(0,-1):t[1];return{type:"paragraph",raw:t[0],text:e,tokens:this.lexer.inline(e)}}}text(e){const t=this.rules.block.text.exec(e);if(t)return{type:"text",raw:t[0],text:t[0],tokens:this.lexer.inline(t[0])}}escape(e){const t=this.rules.inline.escape.exec(e);if(t)return{type:"escape",raw:t[0],text:c(t[1])}}tag(e){const t=this.rules.inline.tag.exec(e);if(t)return!this.lexer.state.inLink&&/^<a /i.test(t[0])?this.lexer.state.inLink=!0:this.lexer.state.inLink&&/^<\/a>/i.test(t[0])&&(this.lexer.state.inLink=!1),!this.lexer.state.inRawBlock&&/^<(pre|code|kbd|script)(\s|>)/i.test(t[0])?this.lexer.state.inRawBlock=!0:this.lexer.state.inRawBlock&&/^<\/(pre|code|kbd|script)(\s|>)/i.test(t[0])&&(this.lexer.state.inRawBlock=!1),{type:"html",raw:t[0],inLink:this.lexer.state.inLink,inRawBlock:this.lexer.state.inRawBlock,block:!1,text:t[0]}}link(e){const t=this.rules.inline.link.exec(e);if(t){const e=t[2].trim();if(!this.options.pedantic&&/^</.test(e)){if(!/>$/.test(e))return;const t=x(e.slice(0,-1),"\\");if((e.length-t.length)%2==0)return}else{const e=function(e,t){if(-1===e.indexOf(t[1]))return-1;let n=0;for(let s=0;s<e.length;s++)if("\\"===e[s])s++;else if(e[s]===t[0])n++;else if(e[s]===t[1]&&(n--,n<0))return s;return-1}(t[2],"()");if(e>-1){const n=(0===t[0].indexOf("!")?5:4)+t[1].length+e;t[2]=t[2].substring(0,e),t[0]=t[0].substring(0,n).trim(),t[3]=""}}let n=t[2],s="";if(this.options.pedantic){const e=/^([^'"]*[^\s])\s+(['"])(.*)\2/.exec(n);e&&(n=e[1],s=e[3])}else s=t[3]?t[3].slice(1,-1):"";return n=n.trim(),/^</.test(n)&&(n=this.options.pedantic&&!/>$/.test(e)?n.slice(1):n.slice(1,-1)),b(t,{href:n?n.replace(this.rules.inline.anyPunctuation,"$1"):n,title:s?s.replace(this.rules.inline.anyPunctuation,"$1"):s},t[0],this.lexer)}}reflink(e,t){let n;if((n=this.rules.inline.reflink.exec(e))||(n=this.rules.inline.nolink.exec(e))){const e=t[(n[2]||n[1]).replace(/\s+/g," ").toLowerCase()];if(!e){const e=n[0].charAt(0);return{type:"text",raw:e,text:e}}return b(n,e,n[0],this.lexer)}}emStrong(e,t,n=""){let s=this.rules.inline.emStrongLDelim.exec(e);if(!s)return;if(s[3]&&n.match(/[\p{L}\p{N}]/u))return;if(!(s[1]||s[2]||"")||!n||this.rules.inline.punctuation.exec(n)){const n=[...s[0]].length-1;let r,i,l=n,o=0;const a="*"===s[0][0]?this.rules.inline.emStrongRDelimAst:this.rules.inline.emStrongRDelimUnd;for(a.lastIndex=0,t=t.slice(-1*e.length+n);null!=(s=a.exec(t));){if(r=s[1]||s[2]||s[3]||s[4]||s[5]||s[6],!r)continue;if(i=[...r].length,s[3]||s[4]){l+=i;continue}if((s[5]||s[6])&&n%3&&!((n+i)%3)){o+=i;continue}if(l-=i,l>0)continue;i=Math.min(i,i+l+o);const t=[...s[0]][0].length,a=e.slice(0,n+s.index+t+i);if(Math.min(n,i)%2){const e=a.slice(1,-1);return{type:"em",raw:a,text:e,tokens:this.lexer.inlineTokens(e)}}const c=a.slice(2,-2);return{type:"strong",raw:a,text:c,tokens:this.lexer.inlineTokens(c)}}}}codespan(e){const t=this.rules.inline.code.exec(e);if(t){let e=t[2].replace(/\n/g," ");const n=/[^ ]/.test(e),s=/^ /.test(e)&&/ $/.test(e);return n&&s&&(e=e.substring(1,e.length-1)),e=c(e,!0),{type:"codespan",raw:t[0],text:e}}}br(e){const t=this.rules.inline.br.exec(e);if(t)return{type:"br",raw:t[0]}}del(e){const t=this.rules.inline.del.exec(e);if(t)return{type:"del",raw:t[0],text:t[2],tokens:this.lexer.inlineTokens(t[2])}}autolink(e){const t=this.rules.inline.autolink.exec(e);if(t){let e,n;return"@"===t[2]?(e=c(t[1]),n="mailto:"+e):(e=c(t[1]),n=e),{type:"link",raw:t[0],text:e,href:n,tokens:[{type:"text",raw:e,text:e}]}}}url(e){let t;if(t=this.rules.inline.url.exec(e)){let e,n;if("@"===t[2])e=c(t[0]),n="mailto:"+e;else{let s;do{s=t[0],t[0]=this.rules.inline._backpedal.exec(t[0])?.[0]??""}while(s!==t[0]);e=c(t[0]),n="www."===t[1]?"http://"+t[0]:t[0]}return{type:"link",raw:t[0],text:e,href:n,tokens:[{type:"text",raw:e,text:e}]}}}inlineText(e){const t=this.rules.inline.text.exec(e);if(t){let e;return e=this.lexer.state.inRawBlock?t[0]:c(t[0]),{type:"text",raw:t[0],text:e}}}}const m=/^ {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/,y=/(?:[*+-]|\d{1,9}[.)])/,$=k(/^(?!bull |blockCode|fences|blockquote|heading|html)((?:.|\n(?!\s*?\n|bull |blockCode|fences|blockquote|heading|html))+?)\n {0,3}(=+|-+) *(?:\n+|$)/).replace(/bull/g,y).replace(/blockCode/g,/ {4}/).replace(/fences/g,/ {0,3}(?:`{3,}|~{3,})/).replace(/blockquote/g,/ {0,3}>/).replace(/heading/g,/ {0,3}#{1,6}/).replace(/html/g,/ {0,3}<[^\n>]+>\n/).getRegex(),z=/^([^\n]+(?:\n(?!hr|heading|lheading|blockquote|fences|list|html|table| +\n)[^\n]+)*)/,T=/(?!\s*\])(?:\\.|[^\[\]\\])+/,R=k(/^ {0,3}\[(label)\]: *(?:\n *)?([^<\s][^\s]*|<.*?>)(?:(?: +(?:\n *)?| *\n *)(title))? *(?:\n+|$)/).replace("label",T).replace("title",/(?:"(?:\\"?|[^"\\])*"|'[^'\n]*(?:\n[^'\n]+)*\n?'|\([^()]*\))/).getRegex(),_=k(/^( {0,3}bull)([ \t][^\n]+?)?(?:\n|$)/).replace(/bull/g,y).getRegex(),A="address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul",S=/<!--(?:-?>|[\s\S]*?(?:-->|$))/,I=k("^ {0,3}(?:<(script|pre|style|textarea)[\\s>][\\s\\S]*?(?:</\\1>[^\\n]*\\n+|$)|comment[^\\n]*(\\n+|$)|<\\?[\\s\\S]*?(?:\\?>\\n*|$)|<![A-Z][\\s\\S]*?(?:>\\n*|$)|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>\\n*|$)|</?(tag)(?: +|\\n|/?>)[\\s\\S]*?(?:(?:\\n *)+\\n|$)|<(?!script|pre|style|textarea)([a-z][\\w-]*)(?:attribute)*? */?>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n *)+\\n|$)|</(?!script|pre|style|textarea)[a-z][\\w-]*\\s*>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n *)+\\n|$))","i").replace("comment",S).replace("tag",A).replace("attribute",/ +[a-zA-Z:_][\w.:-]*(?: *= *"[^"\n]*"| *= *'[^'\n]*'| *= *[^\s"'=<>`]+)?/).getRegex(),E=k(z).replace("hr",m).replace("heading"," {0,3}#{1,6}(?:\\s|$)").replace("|lheading","").replace("|table","").replace("blockquote"," {0,3}>").replace("fences"," {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n").replace("list"," {0,3}(?:[*+-]|1[.)]) ").replace("html","</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)").replace("tag",A).getRegex(),q={blockquote:k(/^( {0,3}> ?(paragraph|[^\n]*)(?:\n|$))+/).replace("paragraph",E).getRegex(),code:/^( {4}[^\n]+(?:\n(?: *(?:\n|$))*)?)+/,def:R,fences:/^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}\1[~`]* *(?=\n|$)|$)/,heading:/^ {0,3}(#{1,6})(?=\s|$)(.*)(?:\n+|$)/,hr:m,html:I,lheading:$,list:_,newline:/^(?: *(?:\n|$))+/,paragraph:E,table:f,text:/^[^\n]+/},Z=k("^ *([^\\n ].*)\\n {0,3}((?:\\| *)?:?-+:? *(?:\\| *:?-+:? *)*(?:\\| *)?)(?:\\n((?:(?! *\\n|hr|heading|blockquote|code|fences|list|html).*(?:\\n|$))*)\\n*|$)").replace("hr",m).replace("heading"," {0,3}#{1,6}(?:\\s|$)").replace("blockquote"," {0,3}>").replace("code"," {4}[^\\n]").replace("fences"," {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n").replace("list"," {0,3}(?:[*+-]|1[.)]) ").replace("html","</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)").replace("tag",A).getRegex(),L={...q,table:Z,paragraph:k(z).replace("hr",m).replace("heading"," {0,3}#{1,6}(?:\\s|$)").replace("|lheading","").replace("table",Z).replace("blockquote"," {0,3}>").replace("fences"," {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n").replace("list"," {0,3}(?:[*+-]|1[.)]) ").replace("html","</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)").replace("tag",A).getRegex()},P={...q,html:k("^ *(?:comment *(?:\\n|\\s*$)|<(tag)[\\s\\S]+?</\\1> *(?:\\n{2,}|\\s*$)|<tag(?:\"[^\"]*\"|'[^']*'|\\s[^'\"/>\\s]*)*?/?> *(?:\\n{2,}|\\s*$))").replace("comment",S).replace(/tag/g,"(?!(?:a|em|strong|small|s|cite|q|dfn|abbr|data|time|code|var|samp|kbd|sub|sup|i|b|u|mark|ruby|rt|rp|bdi|bdo|span|br|wbr|ins|del|img)\\b)\\w+(?!:|[^\\w\\s@]*@)\\b").getRegex(),def:/^ *\[([^\]]+)\]: *<?([^\s>]+)>?(?: +(["(][^\n]+[")]))? *(?:\n+|$)/,heading:/^(#{1,6})(.*)(?:\n+|$)/,fences:f,lheading:/^(.+?)\n {0,3}(=+|-+) *(?:\n+|$)/,paragraph:k(z).replace("hr",m).replace("heading"," *#{1,6} *[^\n]").replace("lheading",$).replace("|table","").replace("blockquote"," {0,3}>").replace("|fences","").replace("|list","").replace("|html","").replace("|tag","").getRegex()},Q=/^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/,v=/^( {2,}|\\)\n(?!\s*$)/,B="\\p{P}\\p{S}",C=k(/^((?![*_])[\spunctuation])/,"u").replace(/punctuation/g,B).getRegex(),M=k(/^(?:\*+(?:((?!\*)[punct])|[^\s*]))|^_+(?:((?!_)[punct])|([^\s_]))/,"u").replace(/punct/g,B).getRegex(),O=k("^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)[punct](\\*+)(?=[\\s]|$)|[^punct\\s](\\*+)(?!\\*)(?=[punct\\s]|$)|(?!\\*)[punct\\s](\\*+)(?=[^punct\\s])|[\\s](\\*+)(?!\\*)(?=[punct])|(?!\\*)[punct](\\*+)(?!\\*)(?=[punct])|[^punct\\s](\\*+)(?=[^punct\\s])","gu").replace(/punct/g,B).getRegex(),D=k("^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)[punct](_+)(?=[\\s]|$)|[^punct\\s](_+)(?!_)(?=[punct\\s]|$)|(?!_)[punct\\s](_+)(?=[^punct\\s])|[\\s](_+)(?!_)(?=[punct])|(?!_)[punct](_+)(?!_)(?=[punct])","gu").replace(/punct/g,B).getRegex(),j=k(/\\([punct])/,"gu").replace(/punct/g,B).getRegex(),H=k(/^<(scheme:[^\s\x00-\x1f<>]*|email)>/).replace("scheme",/[a-zA-Z][a-zA-Z0-9+.-]{1,31}/).replace("email",/[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_])/).getRegex(),U=k(S).replace("(?:--\x3e|$)","--\x3e").getRegex(),X=k("^comment|^</[a-zA-Z][\\w:-]*\\s*>|^<[a-zA-Z][\\w-]*(?:attribute)*?\\s*/?>|^<\\?[\\s\\S]*?\\?>|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>").replace("comment",U).replace("attribute",/\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?/).getRegex(),F=/(?:\[(?:\\.|[^\[\]\\])*\]|\\.|`[^`]*`|[^\[\]\\`])*?/,N=k(/^!?\[(label)\]\(\s*(href)(?:\s+(title))?\s*\)/).replace("label",F).replace("href",/<(?:\\.|[^\n<>\\])+>|[^\s\x00-\x1f]*/).replace("title",/"(?:\\"?|[^"\\])*"|'(?:\\'?|[^'\\])*'|\((?:\\\)?|[^)\\])*\)/).getRegex(),G=k(/^!?\[(label)\]\[(ref)\]/).replace("label",F).replace("ref",T).getRegex(),J=k(/^!?\[(ref)\](?:\[\])?/).replace("ref",T).getRegex(),K={_backpedal:f,anyPunctuation:j,autolink:H,blockSkip:/\[[^[\]]*?\]\([^\(\)]*?\)|`[^`]*?`|<[^<>]*?>/g,br:v,code:/^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/,del:f,emStrongLDelim:M,emStrongRDelimAst:O,emStrongRDelimUnd:D,escape:Q,link:N,nolink:J,punctuation:C,reflink:G,reflinkSearch:k("reflink|nolink(?!\\()","g").replace("reflink",G).replace("nolink",J).getRegex(),tag:X,text:/^(`+|[^`])(?:(?= {2,}\n)|[\s\S]*?(?:(?=[\\<!\[`*_]|\b_|$)|[^ ](?= {2,}\n)))/,url:f},V={...K,link:k(/^!?\[(label)\]\((.*?)\)/).replace("label",F).getRegex(),reflink:k(/^!?\[(label)\]\s*\[([^\]]*)\]/).replace("label",F).getRegex()},W={...K,escape:k(Q).replace("])","~|])").getRegex(),url:k(/^((?:ftp|https?):\/\/|www\.)(?:[a-zA-Z0-9\-]+\.?)+[^\s<]*|^email/,"i").replace("email",/[A-Za-z0-9._+-]+(@)[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![-_])/).getRegex(),_backpedal:/(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/,del:/^(~~?)(?=[^\s~])([\s\S]*?[^\s~])\1(?=[^~]|$)/,text:/^([`~]+|[^`~])(?:(?= {2,}\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|https?:\/\/|ftp:\/\/|www\.|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)))/},Y={...W,br:k(v).replace("{2,}","*").getRegex(),text:k(W.text).replace("\\b_","\\b_| {2,}\\n").replace(/\{2,\}/g,"*").getRegex()},ee={normal:q,gfm:L,pedantic:P},te={normal:K,gfm:W,breaks:Y,pedantic:V};class ne{tokens;options;state;tokenizer;inlineQueue;constructor(t){this.tokens=[],this.tokens.links=Object.create(null),this.options=t||e.defaults,this.options.tokenizer=this.options.tokenizer||new w,this.tokenizer=this.options.tokenizer,this.tokenizer.options=this.options,this.tokenizer.lexer=this,this.inlineQueue=[],this.state={inLink:!1,inRawBlock:!1,top:!0};const n={block:ee.normal,inline:te.normal};this.options.pedantic?(n.block=ee.pedantic,n.inline=te.pedantic):this.options.gfm&&(n.block=ee.gfm,this.options.breaks?n.inline=te.breaks:n.inline=te.gfm),this.tokenizer.rules=n}static get rules(){return{block:ee,inline:te}}static lex(e,t){return new ne(t).lex(e)}static lexInline(e,t){return new ne(t).inlineTokens(e)}lex(e){e=e.replace(/\r\n|\r/g,"\n"),this.blockTokens(e,this.tokens);for(let e=0;e<this.inlineQueue.length;e++){const t=this.inlineQueue[e];this.inlineTokens(t.src,t.tokens)}return this.inlineQueue=[],this.tokens}blockTokens(e,t=[]){let n,s,r,i;for(e=this.options.pedantic?e.replace(/\t/g,"    ").replace(/^ +$/gm,""):e.replace(/^( *)(\t+)/gm,((e,t,n)=>t+"    ".repeat(n.length)));e;)if(!(this.options.extensions&&this.options.extensions.block&&this.options.extensions.block.some((s=>!!(n=s.call({lexer:this},e,t))&&(e=e.substring(n.raw.length),t.push(n),!0)))))if(n=this.tokenizer.space(e))e=e.substring(n.raw.length),1===n.raw.length&&t.length>0?t[t.length-1].raw+="\n":t.push(n);else if(n=this.tokenizer.code(e))e=e.substring(n.raw.length),s=t[t.length-1],!s||"paragraph"!==s.type&&"text"!==s.type?t.push(n):(s.raw+="\n"+n.raw,s.text+="\n"+n.text,this.inlineQueue[this.inlineQueue.length-1].src=s.text);else if(n=this.tokenizer.fences(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.heading(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.hr(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.blockquote(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.list(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.html(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.def(e))e=e.substring(n.raw.length),s=t[t.length-1],!s||"paragraph"!==s.type&&"text"!==s.type?this.tokens.links[n.tag]||(this.tokens.links[n.tag]={href:n.href,title:n.title}):(s.raw+="\n"+n.raw,s.text+="\n"+n.raw,this.inlineQueue[this.inlineQueue.length-1].src=s.text);else if(n=this.tokenizer.table(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.lheading(e))e=e.substring(n.raw.length),t.push(n);else{if(r=e,this.options.extensions&&this.options.extensions.startBlock){let t=1/0;const n=e.slice(1);let s;this.options.extensions.startBlock.forEach((e=>{s=e.call({lexer:this},n),"number"==typeof s&&s>=0&&(t=Math.min(t,s))})),t<1/0&&t>=0&&(r=e.substring(0,t+1))}if(this.state.top&&(n=this.tokenizer.paragraph(r)))s=t[t.length-1],i&&"paragraph"===s.type?(s.raw+="\n"+n.raw,s.text+="\n"+n.text,this.inlineQueue.pop(),this.inlineQueue[this.inlineQueue.length-1].src=s.text):t.push(n),i=r.length!==e.length,e=e.substring(n.raw.length);else if(n=this.tokenizer.text(e))e=e.substring(n.raw.length),s=t[t.length-1],s&&"text"===s.type?(s.raw+="\n"+n.raw,s.text+="\n"+n.text,this.inlineQueue.pop(),this.inlineQueue[this.inlineQueue.length-1].src=s.text):t.push(n);else if(e){const t="Infinite loop on byte: "+e.charCodeAt(0);if(this.options.silent){console.error(t);break}throw new Error(t)}}return this.state.top=!0,t}inline(e,t=[]){return this.inlineQueue.push({src:e,tokens:t}),t}inlineTokens(e,t=[]){let n,s,r,i,l,o,a=e;if(this.tokens.links){const e=Object.keys(this.tokens.links);if(e.length>0)for(;null!=(i=this.tokenizer.rules.inline.reflinkSearch.exec(a));)e.includes(i[0].slice(i[0].lastIndexOf("[")+1,-1))&&(a=a.slice(0,i.index)+"["+"a".repeat(i[0].length-2)+"]"+a.slice(this.tokenizer.rules.inline.reflinkSearch.lastIndex))}for(;null!=(i=this.tokenizer.rules.inline.blockSkip.exec(a));)a=a.slice(0,i.index)+"["+"a".repeat(i[0].length-2)+"]"+a.slice(this.tokenizer.rules.inline.blockSkip.lastIndex);for(;null!=(i=this.tokenizer.rules.inline.anyPunctuation.exec(a));)a=a.slice(0,i.index)+"++"+a.slice(this.tokenizer.rules.inline.anyPunctuation.lastIndex);for(;e;)if(l||(o=""),l=!1,!(this.options.extensions&&this.options.extensions.inline&&this.options.extensions.inline.some((s=>!!(n=s.call({lexer:this},e,t))&&(e=e.substring(n.raw.length),t.push(n),!0)))))if(n=this.tokenizer.escape(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.tag(e))e=e.substring(n.raw.length),s=t[t.length-1],s&&"text"===n.type&&"text"===s.type?(s.raw+=n.raw,s.text+=n.text):t.push(n);else if(n=this.tokenizer.link(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.reflink(e,this.tokens.links))e=e.substring(n.raw.length),s=t[t.length-1],s&&"text"===n.type&&"text"===s.type?(s.raw+=n.raw,s.text+=n.text):t.push(n);else if(n=this.tokenizer.emStrong(e,a,o))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.codespan(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.br(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.del(e))e=e.substring(n.raw.length),t.push(n);else if(n=this.tokenizer.autolink(e))e=e.substring(n.raw.length),t.push(n);else if(this.state.inLink||!(n=this.tokenizer.url(e))){if(r=e,this.options.extensions&&this.options.extensions.startInline){let t=1/0;const n=e.slice(1);let s;this.options.extensions.startInline.forEach((e=>{s=e.call({lexer:this},n),"number"==typeof s&&s>=0&&(t=Math.min(t,s))})),t<1/0&&t>=0&&(r=e.substring(0,t+1))}if(n=this.tokenizer.inlineText(r))e=e.substring(n.raw.length),"_"!==n.raw.slice(-1)&&(o=n.raw.slice(-1)),l=!0,s=t[t.length-1],s&&"text"===s.type?(s.raw+=n.raw,s.text+=n.text):t.push(n);else if(e){const t="Infinite loop on byte: "+e.charCodeAt(0);if(this.options.silent){console.error(t);break}throw new Error(t)}}else e=e.substring(n.raw.length),t.push(n);return t}}class se{options;constructor(t){this.options=t||e.defaults}code(e,t,n){const s=(t||"").match(/^\S*/)?.[0];return e=e.replace(/\n$/,"")+"\n",s?'<pre><code class="language-'+c(s)+'">'+(n?e:c(e,!0))+"</code></pre>\n":"<pre><code>"+(n?e:c(e,!0))+"</code></pre>\n"}blockquote(e){return`<blockquote>\n${e}</blockquote>\n`}html(e,t){return e}heading(e,t,n){return`<h${t}>${e}</h${t}>\n`}hr(){return"<hr>\n"}list(e,t,n){const s=t?"ol":"ul";return"<"+s+(t&&1!==n?' start="'+n+'"':"")+">\n"+e+"</"+s+">\n"}listitem(e,t,n){return`<li>${e}</li>\n`}checkbox(e){return"<input "+(e?'checked="" ':"")+'disabled="" type="checkbox">'}paragraph(e){return`<p>${e}</p>\n`}table(e,t){return t&&(t=`<tbody>${t}</tbody>`),"<table>\n<thead>\n"+e+"</thead>\n"+t+"</table>\n"}tablerow(e){return`<tr>\n${e}</tr>\n`}tablecell(e,t){const n=t.header?"th":"td";return(t.align?`<${n} align="${t.align}">`:`<${n}>`)+e+`</${n}>\n`}strong(e){return`<strong>${e}</strong>`}em(e){return`<em>${e}</em>`}codespan(e){return`<code>${e}</code>`}br(){return"<br>"}del(e){return`<del>${e}</del>`}link(e,t,n){const s=g(e);if(null===s)return n;let r='<a href="'+(e=s)+'"';return t&&(r+=' title="'+t+'"'),r+=">"+n+"</a>",r}image(e,t,n){const s=g(e);if(null===s)return n;let r=`<img src="${e=s}" alt="${n}"`;return t&&(r+=` title="${t}"`),r+=">",r}text(e){return e}}class re{strong(e){return e}em(e){return e}codespan(e){return e}del(e){return e}html(e){return e}text(e){return e}link(e,t,n){return""+n}image(e,t,n){return""+n}br(){return""}}class ie{options;renderer;textRenderer;constructor(t){this.options=t||e.defaults,this.options.renderer=this.options.renderer||new se,this.renderer=this.options.renderer,this.renderer.options=this.options,this.textRenderer=new re}static parse(e,t){return new ie(t).parse(e)}static parseInline(e,t){return new ie(t).parseInline(e)}parse(e,t=!0){let n="";for(let s=0;s<e.length;s++){const r=e[s];if(this.options.extensions&&this.options.extensions.renderers&&this.options.extensions.renderers[r.type]){const e=r,t=this.options.extensions.renderers[e.type].call({parser:this},e);if(!1!==t||!["space","hr","heading","code","table","blockquote","list","html","paragraph","text"].includes(e.type)){n+=t||"";continue}}switch(r.type){case"space":continue;case"hr":n+=this.renderer.hr();continue;case"heading":{const e=r;n+=this.renderer.heading(this.parseInline(e.tokens),e.depth,p(this.parseInline(e.tokens,this.textRenderer)));continue}case"code":{const e=r;n+=this.renderer.code(e.text,e.lang,!!e.escaped);continue}case"table":{const e=r;let t="",s="";for(let t=0;t<e.header.length;t++)s+=this.renderer.tablecell(this.parseInline(e.header[t].tokens),{header:!0,align:e.align[t]});t+=this.renderer.tablerow(s);let i="";for(let t=0;t<e.rows.length;t++){const n=e.rows[t];s="";for(let t=0;t<n.length;t++)s+=this.renderer.tablecell(this.parseInline(n[t].tokens),{header:!1,align:e.align[t]});i+=this.renderer.tablerow(s)}n+=this.renderer.table(t,i);continue}case"blockquote":{const e=r,t=this.parse(e.tokens);n+=this.renderer.blockquote(t);continue}case"list":{const e=r,t=e.ordered,s=e.start,i=e.loose;let l="";for(let t=0;t<e.items.length;t++){const n=e.items[t],s=n.checked,r=n.task;let o="";if(n.task){const e=this.renderer.checkbox(!!s);i?n.tokens.length>0&&"paragraph"===n.tokens[0].type?(n.tokens[0].text=e+" "+n.tokens[0].text,n.tokens[0].tokens&&n.tokens[0].tokens.length>0&&"text"===n.tokens[0].tokens[0].type&&(n.tokens[0].tokens[0].text=e+" "+n.tokens[0].tokens[0].text)):n.tokens.unshift({type:"text",text:e+" "}):o+=e+" "}o+=this.parse(n.tokens,i),l+=this.renderer.listitem(o,r,!!s)}n+=this.renderer.list(l,t,s);continue}case"html":{const e=r;n+=this.renderer.html(e.text,e.block);continue}case"paragraph":{const e=r;n+=this.renderer.paragraph(this.parseInline(e.tokens));continue}case"text":{let i=r,l=i.tokens?this.parseInline(i.tokens):i.text;for(;s+1<e.length&&"text"===e[s+1].type;)i=e[++s],l+="\n"+(i.tokens?this.parseInline(i.tokens):i.text);n+=t?this.renderer.paragraph(l):l;continue}default:{const e='Token with "'+r.type+'" type was not found.';if(this.options.silent)return console.error(e),"";throw new Error(e)}}}return n}parseInline(e,t){t=t||this.renderer;let n="";for(let s=0;s<e.length;s++){const r=e[s];if(this.options.extensions&&this.options.extensions.renderers&&this.options.extensions.renderers[r.type]){const e=this.options.extensions.renderers[r.type].call({parser:this},r);if(!1!==e||!["escape","html","link","image","strong","em","codespan","br","del","text"].includes(r.type)){n+=e||"";continue}}switch(r.type){case"escape":{const e=r;n+=t.text(e.text);break}case"html":{const e=r;n+=t.html(e.text);break}case"link":{const e=r;n+=t.link(e.href,e.title,this.parseInline(e.tokens,t));break}case"image":{const e=r;n+=t.image(e.href,e.title,e.text);break}case"strong":{const e=r;n+=t.strong(this.parseInline(e.tokens,t));break}case"em":{const e=r;n+=t.em(this.parseInline(e.tokens,t));break}case"codespan":{const e=r;n+=t.codespan(e.text);break}case"br":n+=t.br();break;case"del":{const e=r;n+=t.del(this.parseInline(e.tokens,t));break}case"text":{const e=r;n+=t.text(e.text);break}default:{const e='Token with "'+r.type+'" type was not found.';if(this.options.silent)return console.error(e),"";throw new Error(e)}}}return n}}class le{options;constructor(t){this.options=t||e.defaults}static passThroughHooks=new Set(["preprocess","postprocess","processAllTokens"]);preprocess(e){return e}postprocess(e){return e}processAllTokens(e){return e}}class oe{defaults={async:!1,breaks:!1,extensions:null,gfm:!0,hooks:null,pedantic:!1,renderer:null,silent:!1,tokenizer:null,walkTokens:null};options=this.setOptions;parse=this.#e(ne.lex,ie.parse);parseInline=this.#e(ne.lexInline,ie.parseInline);Parser=ie;Renderer=se;TextRenderer=re;Lexer=ne;Tokenizer=w;Hooks=le;constructor(...e){this.use(...e)}walkTokens(e,t){let n=[];for(const s of e)switch(n=n.concat(t.call(this,s)),s.type){case"table":{const e=s;for(const s of e.header)n=n.concat(this.walkTokens(s.tokens,t));for(const s of e.rows)for(const e of s)n=n.concat(this.walkTokens(e.tokens,t));break}case"list":{const e=s;n=n.concat(this.walkTokens(e.items,t));break}default:{const e=s;this.defaults.extensions?.childTokens?.[e.type]?this.defaults.extensions.childTokens[e.type].forEach((s=>{const r=e[s].flat(1/0);n=n.concat(this.walkTokens(r,t))})):e.tokens&&(n=n.concat(this.walkTokens(e.tokens,t)))}}return n}use(...e){const t=this.defaults.extensions||{renderers:{},childTokens:{}};return e.forEach((e=>{const n={...e};if(n.async=this.defaults.async||n.async||!1,e.extensions&&(e.extensions.forEach((e=>{if(!e.name)throw new Error("extension name required");if("renderer"in e){const n=t.renderers[e.name];t.renderers[e.name]=n?function(...t){let s=e.renderer.apply(this,t);return!1===s&&(s=n.apply(this,t)),s}:e.renderer}if("tokenizer"in e){if(!e.level||"block"!==e.level&&"inline"!==e.level)throw new Error("extension level must be 'block' or 'inline'");const n=t[e.level];n?n.unshift(e.tokenizer):t[e.level]=[e.tokenizer],e.start&&("block"===e.level?t.startBlock?t.startBlock.push(e.start):t.startBlock=[e.start]:"inline"===e.level&&(t.startInline?t.startInline.push(e.start):t.startInline=[e.start]))}"childTokens"in e&&e.childTokens&&(t.childTokens[e.name]=e.childTokens)})),n.extensions=t),e.renderer){const t=this.defaults.renderer||new se(this.defaults);for(const n in e.renderer){if(!(n in t))throw new Error(`renderer '${n}' does not exist`);if("options"===n)continue;const s=n,r=e.renderer[s],i=t[s];t[s]=(...e)=>{let n=r.apply(t,e);return!1===n&&(n=i.apply(t,e)),n||""}}n.renderer=t}if(e.tokenizer){const t=this.defaults.tokenizer||new w(this.defaults);for(const n in e.tokenizer){if(!(n in t))throw new Error(`tokenizer '${n}' does not exist`);if(["options","rules","lexer"].includes(n))continue;const s=n,r=e.tokenizer[s],i=t[s];t[s]=(...e)=>{let n=r.apply(t,e);return!1===n&&(n=i.apply(t,e)),n}}n.tokenizer=t}if(e.hooks){const t=this.defaults.hooks||new le;for(const n in e.hooks){if(!(n in t))throw new Error(`hook '${n}' does not exist`);if("options"===n)continue;const s=n,r=e.hooks[s],i=t[s];le.passThroughHooks.has(n)?t[s]=e=>{if(this.defaults.async)return Promise.resolve(r.call(t,e)).then((e=>i.call(t,e)));const n=r.call(t,e);return i.call(t,n)}:t[s]=(...e)=>{let n=r.apply(t,e);return!1===n&&(n=i.apply(t,e)),n}}n.hooks=t}if(e.walkTokens){const t=this.defaults.walkTokens,s=e.walkTokens;n.walkTokens=function(e){let n=[];return n.push(s.call(this,e)),t&&(n=n.concat(t.call(this,e))),n}}this.defaults={...this.defaults,...n}})),this}setOptions(e){return this.defaults={...this.defaults,...e},this}lexer(e,t){return ne.lex(e,t??this.defaults)}parser(e,t){return ie.parse(e,t??this.defaults)}#e(e,t){return(n,s)=>{const r={...s},i={...this.defaults,...r};!0===this.defaults.async&&!1===r.async&&(i.silent||console.warn("marked(): The async option was set to true by an extension. The async: false option sent to parse will be ignored."),i.async=!0);const l=this.#t(!!i.silent,!!i.async);if(null==n)return l(new Error("marked(): input parameter is undefined or null"));if("string"!=typeof n)return l(new Error("marked(): input parameter is of type "+Object.prototype.toString.call(n)+", string expected"));if(i.hooks&&(i.hooks.options=i),i.async)return Promise.resolve(i.hooks?i.hooks.preprocess(n):n).then((t=>e(t,i))).then((e=>i.hooks?i.hooks.processAllTokens(e):e)).then((e=>i.walkTokens?Promise.all(this.walkTokens(e,i.walkTokens)).then((()=>e)):e)).then((e=>t(e,i))).then((e=>i.hooks?i.hooks.postprocess(e):e)).catch(l);try{i.hooks&&(n=i.hooks.preprocess(n));let s=e(n,i);i.hooks&&(s=i.hooks.processAllTokens(s)),i.walkTokens&&this.walkTokens(s,i.walkTokens);let r=t(s,i);return i.hooks&&(r=i.hooks.postprocess(r)),r}catch(e){return l(e)}}}#t(e,t){return n=>{if(n.message+="\nPlease report this to https://github.com/markedjs/marked.",e){const e="<p>An error occurred:</p><pre>"+c(n.message+"",!0)+"</pre>";return t?Promise.resolve(e):e}if(t)return Promise.reject(n);throw n}}}const ae=new oe;function ce(e,t){return ae.parse(e,t)}ce.options=ce.setOptions=function(e){return ae.setOptions(e),ce.defaults=ae.defaults,n(ce.defaults),ce},ce.getDefaults=t,ce.defaults=e.defaults,ce.use=function(...e){return ae.use(...e),ce.defaults=ae.defaults,n(ce.defaults),ce},ce.walkTokens=function(e,t){return ae.walkTokens(e,t)},ce.parseInline=ae.parseInline,ce.Parser=ie,ce.parser=ie.parse,ce.Renderer=se,ce.TextRenderer=re,ce.Lexer=ne,ce.lexer=ne.lex,ce.Tokenizer=w,ce.Hooks=le,ce.parse=ce;const he=ce.options,pe=ce.setOptions,ue=ce.use,ke=ce.walkTokens,ge=ce.parseInline,fe=ce,de=ie.parse,xe=ne.lex;e.Hooks=le,e.Lexer=ne,e.Marked=oe,e.Parser=ie,e.Renderer=se,e.TextRenderer=re,e.Tokenizer=w,e.getDefaults=t,e.lexer=xe,e.marked=ce,e.options=he,e.parse=fe,e.parseInline=ge,e.parser=de,e.setOptions=pe,e.use=ue,e.walkTokens=ke}));
    return exports;
  })();

  // ChatGPT writes formulas as \( \), \[ \] or $$ $$.
  function formula(name, level, start, pattern, display) {
    return {
      name,
      level,
      start(src) {
        const i = src.search(start);
        return i < 0 ? undefined : i;
      },
      tokenizer(src) {
        const m = pattern.exec(src);
        return m ? { type: name, raw: m[0], text: m[1] || m[2] } : undefined;
      },
      renderer(token) {
        const tag = display ? 'div' : 'span';
        return '<' + tag + ' class="math" data-tex="' + escapeHtml(token.text.trim()) + '">' +
          escapeHtml(token.raw.trim()) + '</' + tag + '>';
      },
    };
  }

  marked.use({
    breaks: true,
    extensions: [
      formula('blockFormula', 'block', /\\\[|\$\$/, /^ {0,3}(?:\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$)[ \t]*(?:\n|$)/, true),
      formula('inlineFormula', 'inline', /\\\(|\\\[|\$\$/, /^(?:\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\])/, false),
    ],
    renderer: {
      // Show HTML from chats as text, except a few harmless formatting tags.
      html: html => escapeHtml(html.trimEnd())
        .replace(/&lt;(\/?(?:details|summary|sub|sup|br|b|i|u)) ?\/?&gt;/g, '<$1>')
        .replace(/\n/g, '<br>'),
      link: (href, title, text) => /^(https?:|mailto:|files\/)/i.test(href)
        ? '<a href="' + escapeHtml(href) + '" target="_blank" rel="noreferrer">' + text + '</a>' : text,
      // Only exported images are shown; images on other sites become links.
      image: (href, title, text) => /^files\//.test(href)
        ? '<img src="' + escapeHtml(href) + '" alt="' + escapeHtml(text) + '">'
        : '<a href="' + escapeHtml(/^https?:/i.test(href) ? href : '#') + '" target="_blank" rel="noreferrer">' + escapeHtml(text || href) + '</a>',
    },
  });

  // Chats with formulas load KaTeX when opened. Without internet the formula source is shown.
  const KATEX_URL = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min';
  const KATEX_HTML = `
<link rel="stylesheet" href="${KATEX_URL}.css" crossorigin="anonymous" integrity="sha384-nB0miv6/jRmo5UMMR1wu3Gz6NLsoTkbqJghGIsx//Rlm+ZU03BU6SQNC66uf4l5+">
<script nonce="export" src="${KATEX_URL}.js" crossorigin="anonymous" integrity="sha384-7zkQWkzuo3B5mTepMUcHkMB5jZaolc2xDwL6VFqjFALcbeS9Ggm/Yr2r3Dy4lfFg"></script>
<script nonce="export">
  for (const el of document.querySelectorAll('.math')) {
    katex.render(el.dataset.tex, el, { displayMode: el.tagName === 'DIV', throwOnError: false });
  }
</script>`;

  function markdownToHtml(md, title) {
    const body = marked.parse(md);
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-export'; style-src 'unsafe-inline' https://cdn.jsdelivr.net; font-src https://cdn.jsdelivr.net; img-src 'self' file:">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 16px/1.6 "Segoe UI", system-ui, sans-serif; color: #1f2328; max-width: 860px; margin: 32px auto; padding: 0 20px; overflow-wrap: anywhere; }
  h1, h2 { border-bottom: 1px solid #d1d9e0; padding-bottom: .25em; }
  h1, h2, h3, h4 { line-height: 1.25; margin: 1.3em 0 .6em; break-after: avoid; }
  sub { color: #59636e; }
  code { font: .88em Consolas, Menlo, monospace; background: #eff1f3; padding: .15em .35em; border-radius: 4px; }
  pre { background: #f6f8fa; border: 1px solid #d1d9e0; border-radius: 6px; padding: 12px 14px; white-space: pre-wrap; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; }
  th, td { border: 1px solid #d1d9e0; padding: 6px 12px; text-align: left; vertical-align: top; overflow-wrap: break-word; }
  th { background: #f6f8fa; }
  blockquote { border-left: 3px solid #d1d9e0; margin-left: 0; padding-left: 14px; color: #59636e; }
  img { max-width: 100%; }
  hr { border: 0; border-top: 1px solid #d1d9e0; margin: 1.5em 0; }
  a { color: #0969da; text-decoration: none; }
  details { margin: 1em 0; }
  div.math { margin: 1em 0; overflow-x: auto; }
</style></head>
<body>
${body}${body.includes('class="math"') ? KATEX_HTML : ''}
</body></html>`;
  }

  // ── Minimal ZIP writer (STORE, no compression) ───────────

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
  }

  function createZip() {
    const encoder = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    const usedNames = new Set();

    function uniqueName(name) {
      if (!usedNames.has(name)) { usedNames.add(name); return name; }
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let i = 2;
      while (usedNames.has(stem + '_' + i + ext)) i++;
      const n = stem + '_' + i + ext;
      usedNames.add(n);
      return n;
    }

    return {
      isFull() {
        return offset > CONFIG.MAX_ZIP_PART_MB * 1024 * 1024 || central.length / 2 > 50000;
      },

      addFile(name, content, mtime) {
        name = uniqueName(name);
        const nameBytes = encoder.encode(name);
        const data = typeof content === 'string' ? encoder.encode(content) : content;
        const crc = crc32(data);
        const { time, date } = dosDateTime(mtime || new Date());

        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, 0x04034b50, true);   // local file header signature
        local.setUint16(4, 20, true);           // version needed
        local.setUint16(6, 0x0800, true);       // flags: UTF-8 filename
        local.setUint16(8, 0, true);            // method: store
        local.setUint16(10, time, true);
        local.setUint16(12, date, true);
        local.setUint32(14, crc, true);
        local.setUint32(18, data.length, true); // compressed size
        local.setUint32(22, data.length, true); // uncompressed size
        local.setUint16(26, nameBytes.length, true);
        local.setUint16(28, 0, true);           // extra length

        const cen = new DataView(new ArrayBuffer(46));
        cen.setUint32(0, 0x02014b50, true);     // central dir signature
        cen.setUint16(4, 20, true);             // version made by
        cen.setUint16(6, 20, true);             // version needed
        cen.setUint16(8, 0x0800, true);
        cen.setUint16(10, 0, true);
        cen.setUint16(12, time, true);
        cen.setUint16(14, date, true);
        cen.setUint32(16, crc, true);
        cen.setUint32(20, data.length, true);
        cen.setUint32(24, data.length, true);
        cen.setUint16(28, nameBytes.length, true);
        cen.setUint16(30, 0, true);             // extra
        cen.setUint16(32, 0, true);             // comment
        cen.setUint16(34, 0, true);             // disk
        cen.setUint16(36, 0, true);             // internal attrs
        cen.setUint32(38, 0, true);             // external attrs
        cen.setUint32(42, offset, true);        // local header offset

        chunks.push(new Uint8Array(local.buffer), nameBytes, data);
        central.push(new Uint8Array(cen.buffer), nameBytes);
        offset += 30 + nameBytes.length + data.length;
        if (offset > 0xFFFFFFFF) throw new Error('Export exceeds 4 GB ZIP limit.');
      },

      toBlob() {
        const count = central.length / 2;
        if (count > 0xFFFF) throw new Error('Too many files for a standard ZIP (max 65535).');
        const cdSize = central.reduce((s, c) => s + c.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);     // end of central dir signature
        end.setUint16(4, 0, true);
        end.setUint16(6, 0, true);
        end.setUint16(8, count, true);
        end.setUint16(10, count, true);
        end.setUint32(12, cdSize, true);
        end.setUint32(16, offset, true);
        end.setUint16(20, 0, true);
        return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
      },
    };
  }

  // ── Main Export ──────────────────────────────────────────

  log('Starting export...');

  // Step 1: Auth
  log('Getting access token...');
  const token = await getAccessToken();
  const accountId = getWorkspaceAccountId();
  const headers = buildHeaders(token, accountId);
  log('Authenticated.' + (accountId ? ' Workspace: ' + accountId : ' Personal account.'));

  // Step 2: List all conversations (regular + archived + projects)
  log('Fetching conversation list...');
  const MAX = CONFIG.MAX_CONVERSATIONS;
  const errors = [];
  const allConversations = [];
  const seenIds = new Set();
  const limitReached = () => MAX > 0 && allConversations.length >= MAX;
  function addConversations(convs, archived) {
    for (const c of convs) {
      if (limitReached()) break;
      if (seenIds.has(c.id)) continue;
      if (archived) c.is_archived = true;
      seenIds.add(c.id);
      allConversations.push(c);
    }
  }

  addConversations(await listConversations(headers, false, MAX), false);
  if (!limitReached()) {
    log('Checking for archived conversations...');
    addConversations(await listConversations(headers, true, MAX), true);
  }
  if (!limitReached()) {
    log('Checking for project conversations...');
    addConversations(await listProjectConversations(headers, errors), false);
  }
  log('Total conversations to export: ' + allConversations.length);

  // Step 3: Fetch each conversation and write it into the ZIP right away
  const dateStr = new Date().toISOString().slice(0, 10);
  const root = 'chatgpt-export-' + dateStr + '/';
  let zip = createZip();
  const filenames = [];
  let totalBytes = 0;
  const fileAttachments = {};
  const indexRows = [];
  const usedBases = new Set();
  let filesSaved = 0;
  let filesFailed = 0;

  function saveZip(isLast) {
    const blob = zip.toBlob();
    const part = isLast && filenames.length === 0 ? '' : '_part' + (filenames.length + 1);
    const filename = 'chatgpt-export-' + dateStr + part + '.zip';
    triggerDownload(blob, filename);
    filenames.push(filename);
    totalBytes += blob.size;
    log('Saved ' + filename);
  }

  for (let i = 0; i < allConversations.length; i++) {
    const conv = allConversations[i];
    try {
      const resp = await fetchWithRetry(CONFIG.BASE_URL + '/conversation/' + conv.id, headers);
      const fullData = await resp.json();

      const entry = {
        id: conv.id,
        title: conv.title,
        create_time: conv.create_time,
        update_time: conv.update_time,
        is_archived: !!conv.is_archived,
        conversation: fullData,
      };

      let base = baseNameFor(conv);
      if (usedBases.has(base)) {
        let n = 2;
        while (usedBases.has(base + '_' + n)) n++;
        base = base + '_' + n;
      }
      usedBases.add(base);
      const mtime = toDate(conv.update_time) || toDate(conv.create_time) || new Date();

      // Find and (optionally) download every file this conversation references
      const refs = collectFileRefs(fullData.mapping);
      const links = new Map();
      const usedFileNames = new Set();
      entry.files = {};
      let savedHere = 0;

      for (const ref of refs.values()) {
        const record = { name: ref.name || ref.id, conversationId: conv.id, conversationTitle: conv.title };
        if (CONFIG.DOWNLOAD_ATTACHMENTS) {
          try {
            const file = await downloadAttachment(ref, conv.id, headers);
            let name = file.name;
            if (usedFileNames.has(name.toLowerCase())) {
              const dot = name.lastIndexOf('.');
              const stem = dot > 0 ? name.slice(0, dot) : name;
              const ext = dot > 0 ? name.slice(dot) : '';
              let n = 2;
              while (usedFileNames.has((stem + '_' + n + ext).toLowerCase())) n++;
              name = stem + '_' + n + ext;
            }
            usedFileNames.add(name.toLowerCase());

            const zipPath = base + '/files/' + name;
            zip.addFile(root + zipPath, file.bytes, mtime);
            links.set(ref.id, {
              name,
              isImage: ref.isImage || file.contentType.startsWith('image/'),
              path: 'files/' + encodeURIComponent(name),
            });
            record.name = name;
            record.saved_as = zipPath;
            record.size_bytes = file.bytes.length;
            entry.files[ref.id] = 'files/' + name;
            filesSaved++;
            savedHere++;
          } catch (err) {
            record.download_error = err.message;
            entry.files[ref.id] = { error: err.message };
            filesFailed++;
            log('  File not saved (' + ref.id + '): ' + err.message);
          }
          await sleep(CONFIG.DELAY_BETWEEN_ATTACHMENTS);
        }
        fileAttachments[ref.id] = record;
      }

      zip.addFile(root + base + '/conversation.json', JSON.stringify(entry, null, 2), mtime);
      const markdown = conversationToMarkdown(entry, links);
      zip.addFile(root + base + '/conversation.md', markdown, mtime);
      zip.addFile(root + base + '/conversation.html', markdownToHtml(markdown, conv.title || 'Untitled'), mtime);
      indexRows.push({ conv, base, fileCount: savedHere });

      log('(' + (i + 1) + '/' + allConversations.length + ') ' + (conv.title || 'Untitled') +
        (refs.size ? ' [' + savedHere + '/' + refs.size + ' files]' : ''));
    } catch (err) {
      log('ERROR: ' + conv.id + ' - ' + err.message);
      errors.push({ id: conv.id, title: conv.title, error: err.message });
    }

    if (zip.isFull()) {
      saveZip(false);
      zip = createZip();
    }

    await sleep(CONFIG.DELAY_BETWEEN_FETCHES);
  }

  // Step 4: Index + summary, then download the ZIP
  log('Building ZIP file...');

  const rows = indexRows.map((r, n) => {
    const dir = encodeURIComponent(r.base);
    return '<tr><td>' + (n + 1) + '</td><td><a href="' + dir + '/conversation.html">' + escapeHtml(r.conv.title || 'Untitled') + '</a>' +
      (r.conv.is_archived ? ' (archived)' : '') + '</td><td>' + fmtTime(r.conv.create_time).slice(0, 10) + '</td><td>' +
      (r.fileCount || '') + '</td></tr>';
  });
  zip.addFile(root + 'index.html', [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8"><title>ChatGPT Export</title><style>',
    'body { font: 15px/1.5 "Segoe UI", Arial, sans-serif; max-width: 960px; margin: 40px auto; padding: 0 20px; color: #1f2328; }',
    'table { border-collapse: collapse; width: 100%; } th, td { border-bottom: 1px solid #d1d9e0; padding: 8px; text-align: left; }',
    'td:nth-child(3) { white-space: nowrap; } a { color: #0969da; text-decoration: none; }',
    '</style></head><body>',
    '<h1>ChatGPT Export</h1>',
    '<p>Exported ' + dateStr + ' · ' + indexRows.length + ' conversations · ' + filesSaved + ' files' +
      (errors.length || filesFailed ? ' · ' + (errors.length + filesFailed) + ' errors, see export_summary.json' : '') + '</p>',
    '<table><tr><th>#</th><th>Conversation</th><th>Created</th><th>Files</th></tr>',
    ...rows,
    '</table></body></html>',
  ].join('\n'));

  zip.addFile(root + 'export_summary.json', JSON.stringify({
    export_time: new Date().toISOString(),
    source: 'chatgpt-export (github.com/hoya98/chatgpt-export), ZIP edition',
    workspace_account_id: accountId || null,
    conversation_count: indexRows.length,
    attachment_count: Object.keys(fileAttachments).length,
    files_saved: filesSaved,
    files_failed: filesFailed,
    errors: errors,
    attachments: fileAttachments,
  }, null, 2));

  saveZip(true);

  const sizeMB = (totalBytes / 1024 / 1024).toFixed(1);
  log('Done! Exported ' + indexRows.length + ' conversations to ' + filenames.join(', ') + ' (' + sizeMB + ' MB)');
  log(Object.keys(fileAttachments).length + ' attachment references found, ' + filesSaved + ' files saved' +
    (filesFailed ? ', ' + filesFailed + ' could not be downloaded.' : '.'));
  if (errors.length > 0) {
    log(errors.length + ' conversations or projects had errors (see export_summary.json in the ZIP).');
  }

  return {
    conversations: indexRows.length,
    attachments: Object.keys(fileAttachments).length,
    files_saved: filesSaved,
    files_failed: filesFailed,
    errors: errors.length,
    filenames: filenames,
  };
})();