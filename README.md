# Facebook Meta MCP

Remote MCP server for the Facebook Page configured by `FACEBOOK_PAGE_ID` (default: `617709488257979`).

## Tools
- `list_facebook_pages`
- `publish_facebook_text`
- `schedule_facebook_text`
- `publish_facebook_photo` (requires a public direct HTTPS image URL)
- `get_facebook_post`

## Deploy on Render
Create a Node.js Web Service from this repository.
- Build command: `npm install`
- Start command: `npm start`
- Runtime: Node 20 or newer

Set these environment variables in Render (never commit secrets):
- `MCP_ACCESS_TOKEN`: long random bearer secret, at least 32 characters.
- `META_USER_ACCESS_TOKEN`: Meta user access token with required Page access.
- `META_GRAPH_VERSION`: Graph API version enabled for your Meta app (for example `vXX.X`; use the version shown in Meta developer settings).
- `FACEBOOK_PAGE_ID`: optional default/reference Page ID (publishing tools require an explicit `page_id`).

The server derives the Page access token from `GET /me/accounts`; it does not store or print tokens. Grant the Meta app the necessary Page permissions and ensure the authorizing user has task access to the Page.

MCP endpoint: `https://YOUR-SERVICE.onrender.com/mcp`

## Security
Keep the repository private if possible. Never commit access tokens, passwords, or a `.env` file. Protect the MCP endpoint with a unique bearer token. Free Render instances may sleep when idle.
