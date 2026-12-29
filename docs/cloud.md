[← Yimo](../README.md) · [中文](cloud.zh-CN.md)

# Connect to Yimo Cloud

## Try it on the web

1. [Sign in](https://yimo.dev/) with Google, GitHub, or an email link.
2. Open **记忆库** to view one profile across both access scopes. Review initial suggestions individually.
3. In a connected assistant, say “Use Yimo to remember my meeting notes format. List actions first with owners and due dates.” Approve the suggestion on the web if prompted.

## Connect an assistant

For Codex or Muse, copy the connection message from **连接助手** into chat. Click Connect if prompted in Muse. Codex also offers manual and CLI instructions. WorkBuddy uses JSON.

Use a client that supports **Streamable HTTP** and **OAuth**. Add a remote MCP server named `yimo` with this URL:

```text
https://yimo.dev/mcp
```

Leave bearer tokens and custom headers blank. Save the connection, select **Sign in** if prompted, and authorize with the same Yimo account you used on the web. Repeat for each assistant.

Click **允许访问** to grant access to all shared memories. New connections allow imports by default. Disable imports under **连接助手**. Reauthorizing an existing connection preserves its import preference. Existing grants retain their original scope until you revoke and reauthorize. Unassigned records are visible only in the web library.

## Verify shared memory

Ask your assistant:

> Use Yimo to look up “Meeting notes”. How should you format my next meeting summary?

Change the preference on the web. In a fresh conversation with another connected assistant, ask the same question. It should retrieve the updated instructions.

## Tested clients

| Client | Test result |
| --- | --- |
| Codex | OAuth sign-in, saving a memory, and reading it back succeeded. |
| Muse | Connected successfully in user testing. |

WorkBuddy users can [connect locally](local.md#connect-an-assistant) or try the JSON configuration below. One test timed out before authorization. If this happens, check whether the app can reach the MCP URL from its own network environment.

### Codex CLI

```sh
codex mcp add yimo --url https://yimo.dev/mcp
```

If the browser does not open, run `codex mcp login yimo`.

### JSON configuration

For clients that accept `mcpServers` and `streamableHttp`, merge the entry into your existing server list. Some clients use a different transport field.

```json
{
  "mcpServers": {
    "yimo": {
      "type": "streamableHttp",
      "url": "https://yimo.dev/mcp"
    }
  }
}
```

## How assistants use memory

Yimo supplies instructions for on-demand use by default. Automatic calls depend on the client. A work-only assistant can propose a general habit stripped of work details. You decide whether to move it to Personal.

- `get_onboarding` checks permission and `import_memories` proposes up to eight initial facts.
- `get_context` returns a brief overview. Use `recall` for keywords, types or tags and `get_memory` for details by ID.
- `remember` adds a fact. `update_memory` merges or updates by ID and version. Read again after a version conflict. Sensitive facts and unresolved conflicts require your approval.
- `forget` deletes assistant-authored entries by ID and version unless you edited them.

## Privacy and access

Each authorized assistant has scoped access to **shared memories**. Only authorize trusted clients. Keep passwords, access tokens, and private keys out of memories. To revoke access, go to **连接助手 → 撤销授权**. Existing access tokens may remain valid until they expire.

## Migrate existing memories

Under **连接助手**, expand **导入记忆** for a connected assistant, enable imports and send it the copied migration message. Onboarding and migration share the import switch. Migration accepts successive batches of up to 20 facts without using the eight onboarding slots. The assistant can only use sources it can access. Refresh the connection list to see the latest batch totals and review each proposal in **记忆库**.

## Independent access keys

If a browser callback fails, use a client that supports a Bearer token or custom HTTP headers. Under **连接助手**, expand **无法完成浏览器授权？使用独立访问密钥** and create one key per assistant. Choose 7, 30 (default), or 90 days. New keys allow imports. Review each suggestion before it is saved. You can disable imports under **导入记忆**.

Use `https://yimo.dev/mcp`. Paste only the key in a Bearer token field, or use `Authorization: Bearer <key>`. Never put it in chat, shared files or URLs. A key grants access to all shared memories, including deletion of unedited assistant entries. It is displayed once. Revoke lost keys under **已连接的助手**. OAuth connections are independent.
