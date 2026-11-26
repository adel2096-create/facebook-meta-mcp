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
async function getAllPages() {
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
  const server = new McpServer({ name: "facebook-meta-mcp", version: "1.1.0" });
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

app.get("/", (_req,res) => res.status(200).json({ service: "facebook-meta-mcp", status: "ok", endpoint: "/mcp", version: "1.1.0" }));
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
