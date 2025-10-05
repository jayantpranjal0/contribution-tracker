#!/usr/bin/env bun
/**
 * GitHub webhook handler for automatically commenting on PRs with contribution levels
 * 
 * This script can be deployed as a webhook endpoint to automatically comment on PRs
 * when they are opened or when specific events occur.
 * 
 * Usage:
 * - Start webhook server: bun scripts/webhook-handler.ts
 * - Set up GitHub webhook pointing to this endpoint with PR events
 * 
 * Environment variables required:
 * - GITHUB_TOKEN: GitHub token for tscircuitbot
 * - GITHUB_WEBHOOK_SECRET: Secret for validating webhook payloads
 * - GITHUB_BOT_COMMENT_ENABLED: Set to "true" to enable commenting
 * - PORT: Port to run the webhook server (default: 3000)
 */

import { createServer } from "http"
import { createHash, createHmac } from "crypto"
import { analyzePRWithAI } from "lib/ai-stuff/analyze-pr"
import { commentOnPRWithContributionLevel } from "lib/notifications/notify-pr-change"
import { EXCLUDED_BOTS } from "lib/constants"
import { filterDiff } from "lib/data-processing/filter-diff"
import { octokit } from "lib/sdks"
import type { MergedPullRequest } from "lib/types"

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET

interface GitHubWebhookPayload {
  action: string
  number: number
  pull_request: {
    number: number
    title: string
    body: string | null
    state: string
    user: {
      login: string
    }
    html_url: string
    created_at: string
    updated_at: string
    merged_at: string | null
    base: {
      repo: {
        name: string
        owner: {
          login: string
        }
      }
    }
  }
  repository: {
    name: string
    owner: {
      login: string
    }
    full_name: string
  }
}

function verifyWebhookSignature(payload: string, signature: string): boolean {
  if (!WEBHOOK_SECRET) {
    console.warn("⚠️ No webhook secret configured - skipping signature verification")
    return true
  }
  
  const expectedSignature = `sha256=${createHmac("sha256", WEBHOOK_SECRET)
    .update(payload)
    .digest("hex")}`
  
  return signature === expectedSignature
}

function shouldProcessPR(payload: GitHubWebhookPayload): boolean {
  // Only process specific actions
  const validActions = ["opened", "synchronize", "closed"]
  if (!validActions.includes(payload.action)) {
    return false
  }
  
  // Skip bot PRs
  const contributor = payload.pull_request.user.login
  if (EXCLUDED_BOTS.includes(contributor as any) || contributor.includes("[bot]")) {
    return false
  }
  
  // Only process tscircuit organization PRs
  return payload.repository.owner.login === "tscircuit"
}

async function fetchPRDiff(owner: string, repo: string, number: number): Promise<string> {
  try {
    const { data: diffData } = await octokit.pulls.get({
      owner,
      repo,
      pull_number: number,
      mediaType: { format: "diff" },
    })
    
    return filterDiff(String(diffData))
  } catch (error) {
    console.error(`Error fetching diff for PR #${number}:`, error)
    return ""
  }
}

async function processPRWebhook(payload: GitHubWebhookPayload): Promise<void> {
  const { pull_request: pr, repository } = payload
  const repoFullName = repository.full_name
  
  console.log(`📝 Processing PR #${pr.number} in ${repoFullName} (action: ${payload.action})`)
  
  try {
    // Fetch the diff
    const diff = await fetchPRDiff(repository.owner.login, repository.name, pr.number)
    
    // Create MergedPullRequest object
    const prData: MergedPullRequest = {
      number: pr.number,
      state: pr.merged_at ? "merged" : (pr.state as "opened" | "closed"),
      title: pr.title,
      body: pr.body || "",
      user: {
        login: pr.user.login,
      },
      html_url: pr.html_url,
      created_at: pr.created_at,
      merged_at: pr.merged_at || "",
      diff,
    }
    
    // Analyze the PR
    console.log(`🔍 Analyzing PR #${pr.number}`)
    const prAnalysis = await analyzePRWithAI(prData, repoFullName)
    
    // Comment on the PR
    console.log(`💬 Commenting on PR #${pr.number}`)
    await commentOnPRWithContributionLevel(prAnalysis)
    
    console.log(`✅ Successfully processed PR #${pr.number}`)
  } catch (error) {
    console.error(`❌ Error processing PR #${pr.number}:`, error)
    throw error
  }
}

function createWebhookServer() {
  const server = createServer(async (req, res) => {
    // Handle CORS for webhook testing
    res.setHeader("Access-Control-Allow-Origin", "*")
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Hub-Signature-256")
    
    if (req.method === "OPTIONS") {
      res.writeHead(200)
      res.end()
      return
    }
    
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ 
        status: "tscircuit contribution tracker webhook", 
        timestamp: new Date().toISOString(),
        enabled: process.env.GITHUB_BOT_COMMENT_ENABLED === "true"
      }))
      return
    }
    
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Method not allowed" }))
      return
    }
    
    let body = ""
    req.on("data", (chunk) => {
      body += chunk.toString()
    })
    
    req.on("end", async () => {
      try {
        // Verify webhook signature
        const signature = req.headers["x-hub-signature-256"] as string
        if (!verifyWebhookSignature(body, signature)) {
          console.error("❌ Invalid webhook signature")
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Invalid signature" }))
          return
        }
        
        // Parse webhook payload
        const payload: GitHubWebhookPayload = JSON.parse(body)
        
        // Check if this is a PR event we should process
        if (payload.pull_request && shouldProcessPR(payload)) {
          console.log(`🚀 Received PR webhook: ${payload.repository.full_name} #${payload.pull_request.number}`)
          
          await processPRWebhook(payload)
          
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ 
            status: "success", 
            message: `Processed PR #${payload.pull_request.number}` 
          }))
        } else {
          // Not a PR event we care about
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ 
            status: "ignored", 
            message: "Event not processed" 
          }))
        }
      } catch (error) {
        console.error("❌ Webhook error:", error)
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ 
          error: "Internal server error",
          message: error instanceof Error ? error.message : "Unknown error"
        }))
      }
    })
  })
  
  return server
}

async function main() {
  console.log("🤖 Starting tscircuit contribution tracker webhook server...")
  
  // Check required environment variables
  if (!process.env.GITHUB_TOKEN) {
    console.error("❌ GITHUB_TOKEN environment variable is required")
    process.exit(1)
  }
  
  if (!WEBHOOK_SECRET) {
    console.warn("⚠️ GITHUB_WEBHOOK_SECRET not set - webhook signature verification disabled")
  }
  
  const botEnabled = process.env.GITHUB_BOT_COMMENT_ENABLED === "true"
  console.log(`🤖 Bot commenting: ${botEnabled ? "✅ ENABLED" : "❌ DISABLED"}`)
  console.log(`🔧 Set GITHUB_BOT_COMMENT_ENABLED=true to enable commenting`)
  
  const server = createWebhookServer()
  
  server.listen(PORT, () => {
    console.log(`🌐 Webhook server listening on port ${PORT}`)
    console.log(`📡 Webhook URL: http://localhost:${PORT}`)
    console.log("🎯 Configure GitHub webhook to point to this URL with PR events")
    console.log("⚡ Ready to process PR events!")
  })
  
  // Graceful shutdown
  process.on("SIGINT", () => {
    console.log("\\n🛑 Shutting down webhook server...")
    server.close(() => {
      console.log("✅ Server closed")
      process.exit(0)
    })
  })
}

main().catch((error) => {
  console.error("❌ Failed to start webhook server:", error)
  process.exit(1)
})