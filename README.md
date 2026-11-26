# Facebook Meta MCP

Remote MCP server for publishing to Facebook Pages accessible to the connected Meta user.

## Tools

- `list_facebook_pages` — lists all accessible Pages and follows Meta pagination.
- `publish_facebook_post` — one unified publishing tool for immediate or scheduled publishing to selected Pages or every accessible Page:
  - text posts
  - link posts
  - one or multiple photos (up to 10 public HTTPS image URLs)
  - video posts (public HTTPS video URL, optionally with a message)
- `get_facebook_post` — reads a post and its permalink.

For `publish_facebook_post`, omit `page_ids` to target every Page returned by Meta. Supply one ID for a single Page or several IDs for bulk publishing. The tool reports success/failure separately for each Page. Scheduling uses a Unix timestamp in seconds and requires at least 10 minutes lead time.

## Meta permissions and access

The server cannot grant Meta permissions by itself. In the Meta app, request and obtain the permissions required by the publishing operations and the user's access model, typically `pages_show_list`, `pages_read_engagement`, and `pages_manage_posts`. The authorizing user must have the appropriate Page task access (including content creation/publishing) for each target Page. Advanced access and App Review may be required for users or Pages outside app roles/testers. Meta may restrict certain formats, accounts, or scheduling features.

## Deploy on Render

- Build command: `npm install`
- Start command: `npm start`
- Runtime: Node 20 or newer

Set these environment variables in Render (never commit secrets):

- `MCP_ACCESS_TOKEN`: long random bearer secret, at least 32 characters.
- `META_USER_ACCESS_TOKEN`: Meta user access token with the required Page access.
- `META_GRAPH_VERSION`: Graph API version enabled for your Meta app (use the version shown in Meta developer settings).

The server derives Page access tokens from `GET /me/accounts`; tokens are never returned by the page-list tool or printed in logs. Keep the repository private and never commit access tokens or a `.env` file. Free Render instances may sleep when idle.

MCP endpoint: `https://YOUR-SERVICE.onrender.com/mcp`
