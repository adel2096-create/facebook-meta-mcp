import express from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const app = express();
app.use(express.json({ limit: "2mb" }));
const PAGE_ID = process.env.FACEBOOK_PAGE_ID || "617709488257979";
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
async function getPageToken() {
  const data = await graph("me/accounts", "GET", { fields: "id,name,access_token" });
  const page = (data.data || []).find(p => p.id === PAGE_ID);
  if (!page?.access_token) throw new Error("The configured Page was not returned by Meta. Check Page access and permissions.");
  return page.access_token;
}
async function pageGraph(path, method = "GET", fields = {}) {
  return graph(path, method, fields, await getPageToken());
}
function createServer() {
  const server = new McpServer({ name: "facebook-meta-mcp", version: "1.0.0" });
  server.tool("list_facebook_pages", "List the Facebook Page configured for this server.", {}, async () => {
    const data = await graph("me/accounts", "GET", { fields: "id,name" });
    const pages = (data.data || []).filter(p => p.id === PAGE_ID).map(({id,name}) => ({id,name}));
    return { content: [{ type: "text", text: JSON.stringify(pages) }] };
  });
  server.tool("publish_facebook_text", "Publish a text post immediately to the configured Facebook Page.", {
    message: z.string().min(1).max(63206)
  }, async ({message}) => {
    const result = await pageGraph(`${PAGE_ID}/feed`, "POST", { message });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("schedule_facebook_text", "Schedule a text post. scheduled_time must be a Unix timestamp in seconds at least 10 minutes in the future.", {
    message: z.string().min(1).max(63206),
    scheduled_time: z.number().int()
  }, async ({message,scheduled_time}) => {
    if (scheduled_time < Math.floor(Date.now()/1000) + 600) throw new Error("scheduled_time must be at least 10 minutes in the future.");
    const result = await pageGraph(`${PAGE_ID}/feed`, "POST", { message, published: "false", scheduled_publish_time: String(scheduled_time) });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("publish_facebook_photo", "Publish a photo from a publicly accessible direct HTTPS image URL.", {
    image_url: z.string().url(),
    caption: z.string().max(63206).optional()
  }, async ({image_url,caption}) => {
    if (new URL(image_url).protocol !== "https:") throw new Error("image_url must use HTTPS.");
    const fields = { url: image_url };
    if (caption) fields.caption = caption;
    const result = await pageGraph(`${PAGE_ID}/photos`, "POST", fields);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  server.tool("get_facebook_post", "Retrieve details and permalink for a Facebook post ID.", {
    post_id: z.string().min(1)
  }, async ({post_id}) => {
    const result = await pageGraph(post_id, "GET", { fields: "id,message,created_time,permalink_url" });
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
