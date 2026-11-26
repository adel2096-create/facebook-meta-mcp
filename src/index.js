import express from "express";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));

const GRAPH_VERSION = process.env.META_GRAPH_VERSION;
const USER_TOKEN = process.env.META_USER_ACCESS_TOKEN;
const MCP_TOKEN = process.env.MCP_ACCESS_TOKEN;
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://facebook-meta-mcp.onrender.com").replace(/\/$/, "");
const RESOURCE = PUBLIC_URL + "/mcp";

const oauthClients = new Map();
const authorizationCodes = new Map();

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function signAccessToken(payload) {
  const body = base64url(JSON.stringify(payload));
  const signature = crypto.createHmac("sha256", MCP_TOKEN).update(body).digest("base64url");
  return body + "." + signature;
}
function verifyAccessToken(token) {
  if (!MCP_TOKEN || !token) return false;
  if (safeEqual(token, MCP_TOKEN)) return true; // backward-compatible server secret
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac("sha256", MCP_TOKEN).update(parts[0]).digest("base64url");
  if (!safeEqual(parts[1], expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return payload.aud === RESOURCE && Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
function requireConfig() {
  if (!GRAPH_VERSION || !USER_TOKEN) throw new Error("Meta is not configured. Set META_GRAPH_VERSION and META_USER_ACCESS_TOKEN in Render Environment.");
}
async function graph(path, method = "GET", fields = {}, token = USER_TOKEN) {
  requireConfig();
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
  const options = { method, headers: {} };
  if (method === "GET") {
    for (const [k,v] of Object.entries(fields)) url.searchParams.set(k, String(v));
    url.searchParams.set("access_token", token);
  } else {
    options.headers["content-type"] = "application/x-www-form-urlencoded";
    options.body = new URLSearchParams({ ...fields, access_token: token });
  }
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error?.message || `Meta Graph API error (${response.status})`);
  return data;
}
async function getAllPages() {
  requireConfig();
  let url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`);
  url.searchParams.set("fields", "id,name,tasks,access_token");
  url.searchParams.set("limit", "100");
  url.searchParams.set("access_token", USER_TOKEN);
  const pages = [];
  while (url) {
    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error?.message || `Meta Graph API error (${response.status})`);
    pages.push(...(data.data || []));
    url = data.paging?.next ? new URL(data.paging.next) : null;
  }
  return pages;
}
async function pageToken(pageId, pages) {
  const page = pages.find(p => p.id === pageId);
  if (!page?.access_token) throw new Error(`Page ${pageId} is not accessible to this Meta user. Check Page access and permissions.`);
  return page.access_token;
}
async function pageGraph(pageId, path, method, fields, pages) {
  return graph(path, method, fields, await pageToken(pageId, pages));
}
const postInput = {
  page_ids: z.array(z.string().min(1)).optional().describe("Page IDs. Omit to target every Page returned by /me/accounts."),
  message: z.string().max(63206).optional(),
  link: z.string().url().optional(),
  image_urls: z.array(z.string().url()).max(10).optional().describe("One or more publicly accessible HTTPS image URLs."),
  video_url: z.string().url().optional().describe("Publicly accessible video URL. Use alone, without link/image_urls."),
  scheduled_time: z.number().int().optional().describe("Unix timestamp in seconds; omit for immediate publishing. Scheduled time must be at least 10 minutes ahead.")
};
function validatePost({message,link,image_urls,video_url,scheduled_time}) {
  if (!message && !link && !(image_urls?.length) && !video_url) throw new Error("Provide message, link, image_urls, or video_url.");
  if (image_urls?.some(u => new URL(u).protocol !== "https:")) throw new Error("All image_urls must use HTTPS.");
  if (video_url && new URL(video_url).protocol !== "https:") throw new Error("video_url must use HTTPS.");
  if (video_url && (link || image_urls?.length)) throw new Error("Video publishing must be a separate post; do not combine video_url with link or image_urls.");
  if (scheduled_time !== undefined && scheduled_time < Math.floor(Date.now()/1000) + 600) throw new Error("scheduled_time must be at least 10 minutes in the future.");
}
async function publishOne(page, input) {
  const {message,link,image_urls,video_url,scheduled_time} = input;
  const pageId = page.id;
  if (video_url) {
    const fields = { file_url: video_url, description: message || "" };
    if (scheduled_time !== undefined) {
      fields.published = "false";
      fields.scheduled_publish_time = String(scheduled_time);
    }
    return pageGraph(pageId, `${pageId}/videos`, "POST", fields, [page]);
  }
  if (image_urls?.length) {
    const attached = [];
    for (const url of image_urls) {
      const photo = await pageGraph(pageId, `${pageId}/photos`, "POST", { url, published: "false" }, [page]);
      attached.push({ media_fbid: photo.id });
    }
    const fields = { message: message || "", attached_media: JSON.stringify(attached) };
    if (link) fields.link = link;
    if (scheduled_time !== undefined) {
      fields.published = "false";
      fields.scheduled_publish_time = String(scheduled_time);
    }
    return pageGraph(pageId, `${pageId}/feed`, "POST", fields, [page]);
  }
  const fields = { message: message || "" };
  if (link) fields.link = link;
  if (scheduled_time !== undefined) {
    fields.published = "false";
    fields.scheduled_publish_time = String(scheduled_time);
  }
  return pageGraph(pageId, `${pageId}/feed`, "POST", fields, [page]);
}

function createServer() {
  const server = new McpServer({ name: "facebook-meta-mcp", version: "1.2.0" });
  server.tool("list_facebook_pages", "List every Facebook Page accessible to the connected Meta user, following pagination.", {}, async () => {
    const pages = await getAllPages();
    return { content: [{ type: "text", text: JSON.stringify(pages.map(({id,name,tasks}) => ({id,name,tasks}))) }] };
  });
  server.tool("publish_facebook_post", "Publish immediately or schedule a post to one, selected, or all accessible Facebook Pages. Supports text, link, one/multiple photos, or video URL. For a video, provide video_url alone with optional message.", postInput, async input => {
    validatePost(input);
    const pages = await getAllPages();
    const targets = input.page_ids?.length ? pages.filter(p => input.page_ids.includes(p.id)) : pages;
    const missing = input.page_ids?.filter(id => !pages.some(p => p.id === id)) || [];
    if (!targets.length) throw new Error("No accessible target Pages were found.");
    const results = [];
    for (const page of targets) {
      try {
        const result = await publishOne(page, input);
        results.push({ page_id: page.id, page_name: page.name, success: true, result });
      } catch (error) {
        results.push({ page_id: page.id, page_name: page.name, success: false, error: error.message });
      }
    }
    return { content: [{ type: "text", text: JSON.stringify({ results, inaccessible_page_ids: missing, succeeded: results.filter(x=>x.success).length, failed: results.filter(x=>!x.success).length }) }] };
  });
  server.tool("get_facebook_post", "Retrieve details and permalink for a Facebook post ID. Supply the Page ID that owns the post.", {
    page_id: z.string().min(1), post_id: z.string().min(1)
  }, async ({page_id,post_id}) => {
    const pages = await getAllPages();
    const result = await pageGraph(page_id, post_id, "GET", { fields: "id,message,created_time,permalink_url" }, pages);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  return server;
}

// OAuth 2.1 authorization-code + PKCE endpoints used by ChatGPT.
const protectedResourceMetadata = (_req, res) => {
  res.json({
    resource: RESOURCE,
    authorization_servers: [PUBLIC_URL],
    scopes_supported: ["facebook:read", "facebook:publish"],
    bearer_methods_supported: ["header"]
  });
};
// RFC 9728 path-specific metadata for the /mcp protected resource.
app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);
// Keep the origin-level endpoint for clients using the legacy discovery URL.
app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);
app.get("/.well-known/oauth-authorization-server", (_req, res) => {
  res.json({
    issuer: PUBLIC_URL,
    authorization_endpoint: PUBLIC_URL + "/authorize",
    token_endpoint: PUBLIC_URL + "/token",
    registration_endpoint: PUBLIC_URL + "/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["facebook:read", "facebook:publish"]
  });
});
app.post("/register", (req, res) => {
  const body = req.body || {};
  const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!redirects.length || redirects.some(uri => typeof uri !== "string" || !uri.startsWith("https://"))) {
    return res.status(400).json({ error: "invalid_redirect_uri" });
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
    return res.status(400).json({ error: "invalid_client_metadata" });
  }
  const clientId = crypto.randomUUID();
  oauthClients.set(clientId, { redirect_uris: redirects, client_name: body.client_name || "ChatGPT MCP client" });
  return res.status(201).json({
    client_id: clientId,
    client_name: body.client_name || "ChatGPT MCP client",
    redirect_uris: redirects,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  });
});
function validClient(clientId, redirectUri) {
  const client = oauthClients.get(clientId);
  return client && client.redirect_uris.includes(redirectUri);
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[ch]);
}
app.get("/authorize", (req, res) => {
  const { client_id, redirect_uri, response_type, state, code_challenge, code_challenge_method, resource } = req.query;
  if (response_type !== "code" || code_challenge_method !== "S256" || !code_challenge ||
      !validClient(client_id, redirect_uri) || (resource && resource !== RESOURCE)) {
    return res.status(400).send("Invalid OAuth authorization request. Return to ChatGPT and reconnect.");
  }
  res.set("content-type", "text/html; charset=utf-8").send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Facebook Meta MCP</title><body style="font:16px system-ui;max-width:460px;margin:48px auto;padding:20px;color:#17202a"><h2>Connect Facebook Meta MCP</h2><p>Enter the private MCP access key stored in your Render environment. It is checked by this server and is never sent to ChatGPT or Meta.</p><form method="post" action="/authorize"><input type="hidden" name="client_id" value="${escapeHtml(client_id)}"><input type="hidden" name="redirect_uri" value="${escapeHtml(redirect_uri)}"><input type="hidden" name="state" value="${escapeHtml(state || "")}"><input type="hidden" name="code_challenge" value="${escapeHtml(code_challenge)}"><input type="hidden" name="resource" value="${escapeHtml(resource || RESOURCE)}"><label>Private MCP access key<br><input type="password" name="access_key" required autocomplete="current-password" style="box-sizing:border-box;width:100%;padding:12px;margin:10px 0"></label><button style="padding:12px 18px">Authorize ChatGPT</button></form></body></html>`);
});
app.post("/authorize", (req, res) => {
  const { client_id, redirect_uri, state, code_challenge, resource, access_key } = req.body || {};
  if (!validClient(client_id, redirect_uri) || !code_challenge || (resource && resource !== RESOURCE)) {
    return res.status(400).send("Invalid OAuth authorization request.");
  }
  if (!MCP_TOKEN || !safeEqual(access_key, MCP_TOKEN)) {
    return res.status(401).send("Incorrect MCP access key. Return and try again.");
  }
  const code = crypto.randomBytes(32).toString("base64url");
  authorizationCodes.set(code, {
    client_id, redirect_uri, code_challenge, resource: RESOURCE,
    expires_at: Date.now() + 5 * 60 * 1000
  });
  const destination = new URL(redirect_uri);
  destination.searchParams.set("code", code);
  if (state) destination.searchParams.set("state", state);
  return res.redirect(302, destination.toString());
});
app.post("/token", (req, res) => {
  const { grant_type, code, client_id, redirect_uri, code_verifier, resource } = req.body || {};
  if (grant_type !== "authorization_code" || !code || !client_id || !redirect_uri || !code_verifier) {
    return res.status(400).json({ error: "invalid_request" });
  }
  const record = authorizationCodes.get(code);
  authorizationCodes.delete(code);
  if (!record || record.expires_at < Date.now() || record.client_id !== client_id ||
      record.redirect_uri !== redirect_uri || (resource && resource !== RESOURCE)) {
    return res.status(400).json({ error: "invalid_grant" });
  }
  const challenge = crypto.createHash("sha256").update(code_verifier).digest("base64url");
  if (!safeEqual(challenge, record.code_challenge)) return res.status(400).json({ error: "invalid_grant" });
  const now = Math.floor(Date.now() / 1000);
  const accessToken = signAccessToken({ aud: RESOURCE, iat: now, exp: now + 3600, scope: "facebook:read facebook:publish" });
  return res.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope: "facebook:read facebook:publish" });
});

app.get("/", (_req,res) => res.status(200).json({ service: "facebook-meta-mcp", status: "ok", endpoint: "/mcp", version: "1.2.0" }));
app.all("/mcp", async (req,res) => {
  if (!MCP_TOKEN) return res.status(503).json({ error: "MCP_ACCESS_TOKEN is not configured." });
  const auth = req.headers.authorization || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!verifyAccessToken(bearer)) {
    return res.status(401)
      .set("WWW-Authenticate", `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`)
      .json({ error: "Unauthorized" });
  }
  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") return res.sendStatus(405);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createServer();
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  } catch (error) {
    console.error("MCP request failed:", error?.message || "unknown error");
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed." });
  }
});
const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", () => console.log(`Facebook Meta MCP listening on ${port}`));
