# ChatGPT Conversation Export

A browser console script that exports your ChatGPT history to a ZIP file: regular, archived and Project chats, with uploaded files and generated images. It also works in Team/Business workspaces.

It is a modified version of [`scripts/export.js`](https://github.com/hoya98/chatgpt-export/blob/main/scripts/export.js) from [hoya98/chatgpt-export](https://github.com/hoya98/chatgpt-export).

## Usage

1. Log in to [chatgpt.com](https://chatgpt.com) and open the workspace you want to export.
2. Open the browser console (F12, then **Console**).
3. Paste the contents of [`chatgpt_conversation_export.js`](chatgpt_conversation_export.js) and press Enter.
4. Keep the tab open until the console shows `Done!`. The built-in pauses alone take about 15 minutes per 1,000 chats; downloads add to that.

If the browser asks to allow multiple downloads, accept. Extract all ZIP parts into the same folder so the links in `index.md` work.

## Output

```
chatgpt-export-YYYY-MM-DD/
  index.md              table of contents
  export_summary.json   export details, errors and skipped files
  markdown/             one readable transcript per chat
  json/                 the full API response for each chat
  files/                uploaded files and generated images, by chat
```

## Differences from the original

| | Original | This version |
|---|---|---|
| Output | One JSON file | ZIP with a Markdown and a JSON file per chat, plus an index and summary |
| Uploaded files and images | Lists names and IDs only | Downloads them and links them in the transcripts |
| `sediment://` file links in messages | Not detected | Detected |
| Regular chats | Stops at the first page with fewer than 100 chats | Continues until a page comes back empty |
| Archived chats | First 100 | All |
| Project chats | Not looked up | Looked up separately |
| Limit on number of chats | None | Optional, off by default |
| Rate limiting (HTTP 429) | 5 tries, backoff up to 10 seconds | 8 tries, backoff up to 60 seconds |
| Very large exports | One file | Split into ZIP parts of about 1 GB |

The original is shorter and easier to review, and it is faster if you only need the text in a single JSON file.

## Settings

Edit these in `CONFIG` at the top of the script:

| Setting | Default | Purpose |
|---|---|---|
| `MAX_CONVERSATIONS` | `0` | Number of chats to export; `0` means all |
| `DOWNLOAD_ATTACHMENTS` | `true` | Set to `false` for a faster, text-only export |
| `MAX_ATTACHMENT_MB` | `200` | Skip any single file larger than this |
| `MAX_ZIP_PART_MB` | `1000` | Start a new ZIP after this size; lower it if the tab runs out of memory |

## Limitations

- The script uses ChatGPT's undocumented web API, which can change without notice.
- Project export has only been tested against a mock API. Check the console and `export_summary.json` for errors.
- Only the current workspace is exported. Deleted and temporary chats are not included.
- An interrupted export cannot be resumed.
- The ZIP is not encrypted and contains your chat history. Store it safely and do not commit it to a repository.

## License

The original script is MIT licensed, copyright (c) 2026 Marc Nock. See [LICENSE](LICENSE). The "`scripts/` directory" mentioned there refers to the original repository.
