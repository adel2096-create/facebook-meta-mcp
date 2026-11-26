import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const app = express();
app.use(express.json({ limit: "2mb" }));
const GRAPH_VERSION = process.env.META_GRAPH_VERSION;
const USER_TOKEN = process.env.META_USER_ACCESS_TOKEN;
const MCP_TOKEN = process.env.MCP_ACCESS_TOKEN;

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
async function getPageToken(pageId) {
  const data = await graph("me/accounts", "GET", { fields: "id,name,access_token" });
  const page = (data.data || []).find(p => p.id === pageId);
  if (!page?.access_token) throw new Error(`Page ${pageId} is not accessible to this Meta user. Check Page access and permissions.`);
  return page.access_token;
}
async function pageGraph(pageId, path, method = "GET", fields = {}) {
  return graph(path, method, fields, await getPageToken(pageId));
}
function createServer() {
  const server = new McpServer({ name: "facebook-meta-mcp", version: "1.0.0" });
  server.tool("list_facebook_pages", "List all Facebook Pages accessible to the connected Meta user.", {}, async () => {
    const data = await graph("me/accounts", "GET", { fields: "id,name,tasks" });
    const pages = (data.data || []).map(({id,name,tasks}) => ({id,name,tasks}));
    return { content: [{ type: "text", text: JSON.stringify(pages) }] };
  });
  server.tool("publish_facebook_text", "Publish a text post immediately to the selected Facebook Page. Supply its page_id.", {
    page_id: z.string().min(1),
    message: z.string().min(1).max(63206)
  }, async ({page_id,message}) => {
    const result = await pageGraph(page_id, `${page_id}/feed`, "POST", { message });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("schedule_facebook_text", "Schedule a text post on the selected Page. scheduled_time must be a Unix timestamp in seconds at least 10 minutes in the future. Supply page_id.", {
    page_id: z.string().min(1),
    message: z.string().min(1).max(63206),
    scheduled_time: z.number().int()
  }, async ({page_id,message,scheduled_time}) => {
    if (scheduled_time < Math.floor(Date.now()/1000) + 600) throw new Error("scheduled_time must be at least 10 minutes in the future.");
    const result = await pageGraph(page_id, `${page_id}/feed`, "POST", { message, published: "false", scheduled_publish_time: String(scheduled_time) });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("publish_facebook_photo", "Publish a photo on the selected Page from a publicly accessible direct HTTPS image URL. Supply page_id.", {
    page_id: z.string().min(1),
    image_url: z.string().url(),
    caption: z.string().max(63206).optional()
  }, async ({page_id,image_url,caption}) => {
    if (new URL(image_url).protocol !== "https:") throw new Error("image_url must use HTTPS.");
    const fields = { url: image_url };
    if (caption) fields.caption = caption;
    const result = await pageGraph(page_id, `${page_id}/photos`, "POST", fields);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("get_facebook_post", "Retrieve details and permalink for a Facebook post ID. Supply the Page ID that owns the post.", {
    page_id: z.string().min(1),
    post_id: z.string().min(1)
  }, async ({page_id,post_id}) => {
    const result = await pageGraph(page_id, post_id, "GET", { fields: "id,message,created_time,permalink_url" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  return server;
}

app.get("/", (_req,res) => res.status(200).json({ service: "facebook-meta-mcp", status: "ok", endpoint: "/mcp" }));
app.all("/mcp", async (req,res) => {
  if (!MCP_TOKEN) return res.status(503).json({ error: "MCP_ACCESS_TOKEN is not configured." });
  const auth = req.headers.authorization || "";
  if (auth !== `Bearer ${MCP_TOKEN}`) return res.status(401).set("WWW-Authenticate","Bearer").json({ error: "Unauthorized" });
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
