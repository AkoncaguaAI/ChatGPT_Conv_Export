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
 *     index.md                  - table of contents linking every conversation
 *     export_summary.json       - export metadata, errors, attachment references
 *     markdown/<date>_<title>_<id>.md   - readable transcript of each conversation
 *     json/<date>_<title>_<id>.json     - full raw API response for each conversation
 *     files/<date>_<title>_<id>/...     - uploaded files and generated images from that conversation
 *
 * The ZIP is built in pure JavaScript (no external libraries), so it works even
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

            const zipPath = 'files/' + base + '/' + name;
            zip.addFile(root + zipPath, file.bytes, mtime);
            links.set(ref.id, {
              name,
              isImage: ref.isImage || file.contentType.startsWith('image/'),
              path: '../files/' + encodeURIComponent(base) + '/' + encodeURIComponent(name),
            });
            record.name = name;
            record.saved_as = zipPath;
            record.size_bytes = file.bytes.length;
            entry.files[ref.id] = zipPath;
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

      zip.addFile(root + 'json/' + base + '.json', JSON.stringify(entry, null, 2), mtime);
      zip.addFile(root + 'markdown/' + base + '.md', conversationToMarkdown(entry, links), mtime);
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

  const index = [
    '# ChatGPT Export',
    '',
    '- **Exported:** ' + new Date().toISOString(),
    '- **Workspace:** ' + (accountId || 'Personal account'),
    '- **Conversations:** ' + indexRows.length + (errors.length ? ' (' + errors.length + ' failed, see export_summary.json)' : ''),
    '- **Files saved:** ' + filesSaved + (filesFailed ? ' (' + filesFailed + ' could not be downloaded, see export_summary.json)' : ''),
    '',
    '| # | Title | Created | Markdown | JSON | Files |',
    '|---|-------|---------|----------|------|-------|',
  ];
  indexRows.forEach((r, n) => {
    const title = String(r.conv.title || 'Untitled').replace(/\|/g, '\\|');
    const created = fmtTime(r.conv.create_time).slice(0, 10);
    const enc = encodeURIComponent(r.base);
    index.push('| ' + (n + 1) + ' | ' + title + (r.conv.is_archived ? ' *(archived)*' : '') + ' | ' + created +
      ' | [md](markdown/' + enc + '.md) | [json](json/' + enc + '.json) | ' +
      (r.fileCount ? '[' + r.fileCount + '](files/' + enc + '/)' : '') + ' |');
  });
  zip.addFile(root + 'index.md', index.join('\n') + '\n');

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