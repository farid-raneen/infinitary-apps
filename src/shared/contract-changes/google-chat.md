# The Google row reaches Google Chat

A Google row's `client` in `inf:integrations:list` and the `inf:integrations` push may carry `withoutChat: true`: the sign-in left out Google Chat, so Chat actions are refused while Gmail and Calendar work (`integrationClientViewSchema`, `src/shared/integrations.ts`).
Its `client.mcp` may carry `allOff`, every Google MCP service that is off, Google Chat included; `off` still names the Gmail, Calendar, Drive, Docs and Sheets ones among them, and `services` still names Gmail and Calendar.
A view from before has neither field: it shows a sign-in without Chat as connected with no line, and names only Gmail, Calendar, Drive, Docs and Sheets when services are off.
