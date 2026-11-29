# Trust Cloud feature scrub: table stakes vs. agent-memory products

As of 2026-11-28. Living copy: [Claude Doc](https://claude.ai/artifact/1rvghQv2hpP5cPJgxrbEY6).

Trust Cloud's board already covers half of the hosted table stakes (usage, members and roles, logs, memory explorer, billing, docs). The real gaps are on the developer side: webhooks, export and import, a hosted MCP endpoint, framework integrations, scoped filtering, and deletion by user. Provenance is the moat, but only partly: per-memory history and fact validity are now common, so Trust should lead with source-linked staleness and reliance logging, which nobody else offers.

- **Must add before pilots (not on board):** webhooks on memory events, export plus import from Mem0 and Zep, a hosted MCP endpoint, delete-everything-for-a-user, and a spend cap.
- **Already on board, keep going:** T17 usage, T18 members and roles, T19 logs, T20 memory explorer, T12 docs, T13 billing.
- **Enterprise tier, defer until a pilot asks:** SSO, audit log export, BYOK or VPC, SOC 2 report.
- **Lead the pitch with:** staleness when the source changes, reliance records, and a provenance export an auditor can read.

## How they package it

Every hosted product is a free tier with unlimited end users, then usage-metered plans, then an enterprise tier that holds SSO, audit logs and private deployment. Graph features and analytics are the usual paid unlocks.

| Product | Shape | Entry paid plan | What the enterprise tier adds |
| --- | --- | --- | --- |
| [Mem0](https://mem0.ai/pricing) | Memory API: add, search, update, delete, per-memory history | Free (50k adds, 10k retrievals a month with your LLM key), then Custom | Graph memory, Dream consolidation, analytics, SSO, audit logs, on-prem |
| [Zep](https://www.getzep.com/pricing) | Temporal knowledge graph; facts carry validity dates | Flex $125/mo (50k credits, 5 projects, 1 day of API logs) | SSO and SCIM, BYOK, VPC deploy, SOC 2 Type II, HIPAA, 1 year of audit logs |
| [Letta](https://docs.letta.com/pricing) | Stateful agents with git-backed memory files | Pro $20/mo (20 agents, 50 MiB per memory repo) | Shared agents and permissions (Teams Pro) |
| [Supermemory](https://supermemory.ai/pricing) | Memory plus RAG over documents, with connectors | Pro $19/mo; Max $100; Scale $399 | Per-tag access, self-hosting, SSO, forward-deployed engineer |
| [LangMem](https://www.langchain.com/blog/langmem-sdk-launch) | Open-source SDK on LangGraph's store; managed service by signup | No public price | No public details |
| [AWS AgentCore Memory](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/memory.html) | Managed short- and long-term memory with extraction strategies | AWS usage billing | AWS IAM, logging and compliance |

## Comparison

Rows a feature has in three or more products count as table stakes. "Paid" means a paid or enterprise tier only; "Board" means planned for Trust Cloud but not shipped.

| Feature | Mem0 | Zep | Letta | Supermemory | AgentCore | Trust Cloud |
| --- | --- | --- | --- | --- | --- | --- |
| Free tier, unlimited end users | Yes | Yes | Yes (3 agents) | Yes | Pay as you go | Yes |
| Orgs or projects, API keys | Yes | Yes | Yes | Yes | IAM | Yes |
| Members and roles | Yes | Paid (SSO, SCIM) | Teams Pro | Seats; per-tag access on Scale | IAM | Board (T18) |
| Usage and quota view | Yes | Yes | Credits in dollars | Credits, auto top-up cap | CloudWatch | Board (T17) |
| Spend cap or top-up limit | Monthly cap | Auto top-up | Buy credits | Configurable limit | AWS budgets | No |
| API request logs | Dashboard | 1 day, 7 days, 1 year by tier | Run history | Not found | CloudWatch | Board (T19) |
| Browse and edit memories | Dashboard | Graph explorer | ADE, MemFS | Console | Console | Board (T20) |
| Automatic extraction from chat | Yes | Yes (episodes) | Agent-written | Yes | Yes (strategies) | No: explicit remember |
| Scoping by user, agent, session | user, agent, app, run | user, thread, graph | agent, shared blocks | namespaces | namespaces | spaces |
| Metadata and time filters on search | AND, OR, NOT, dates | Yes | Not found | Yes | Namespaces | No: recall takes query, session, step, limit |
| Memory history or versions | Per-memory history | valid_at, invalid_at | git history | update and extend links | Not found | Yes: versions plus custody |
| Expiry or decay | expiration_date, decay | Invalidation | Not found | Auto-forget | Not found | Staleness on source change |
| Webhooks | Yes (memory and ingest events) | Flex Plus | Not found | Not found | EventBridge | No |
| Export and import | Export builder | Not found | Agent files | Mem0 and Zep migration guides | API | No |
| Hosted MCP endpoint | Yes | MCP seats per plan | Yes | Yes | Gateway | No (MCP is upstream only) |
| Framework integrations | Many | Many | SDKs | 20+ incl. LangGraph, Vercel AI SDK | Strands, LangGraph | Not yet |
| Document and connector ingestion | Multimodal | Drive, Slack, Notion and more | Files | Drive, Notion, Gmail, S3, crawler | No | No |
| Consolidation ("dreaming") | Dream (paid) | Observations (paid) | Dreaming | Yes | Summaries | No |
| SSO, audit logs | Paid | Paid | Teams | Enterprise | IAM, CloudTrail | No |
| SOC 2, HIPAA | SOC 2 Type I, HIPAA ready | SOC 2 Type II, HIPAA BAA | Not found | SOC 2, HIPAA BAA | AWS | No |
| Self-host or VPC | On-prem (paid), OSS | VPC (paid) | OSS | Self-host on Scale | Your AWS | OSS Trust |
| Reliance logging | No | No | No | No | No | Yes |

LangMem is left out of the table: it is an SDK over LangGraph's store, with semantic, episodic and procedural memory types and namespaces, and no public hosted product.

## Table stakes Trust Cloud is missing

Nine of these 16 are not on the board yet, and two more are only partly covered. They are sorted with pilot blockers first.

| Priority | Feature | Who has it | On board? | Smallest version that counts |
| --- | --- | --- | --- | --- |
| 1 | Memory explorer: browse, search, edit, delete | All five | Yes (T20) | Make sure it shows custody and versions, not just text |
| 1 | Usage and quota view | All five | Yes (T17) | Ops this month against plan limit |
| 1 | Members and roles | All five | Yes (T18) | Owner, admin, member; seat limits wait for M2 |
| 1 | API request logs | Mem0, Zep, Letta, AgentCore | Yes (T19) | 7 days on Free; longer is a paid lever, as Zep does |
| 1 | Quickstart and API docs | All five | Yes (T12) | 5-minute remember and recall in curl, Python, TypeScript |
| 1 | Hosted MCP endpoint | Mem0, Zep, Letta, Supermemory | No | Expose upstream MCP through the gateway with a space key |
| 1 | Delete all memories for a user or space | Mem0, Zep, Supermemory | No | One call plus a dashboard button, logged as a custody event |
| 1 | Export (JSON, with provenance) | Mem0, Letta, Supermemory | No | Per space download including history and reliance records |
| 2 | Webhooks on memory events | Mem0, Zep (Flex Plus), AgentCore | No | memory.created, memory.superseded, memory.stale, reliance.recorded |
| 2 | Import from Mem0 or Zep | Supermemory (migration guides) | No | Import script that marks imported items as "unverified source" |
| 2 | Scoped and read-only keys | Supermemory (per-tag), AgentCore (IAM) | Partly (U4 upstream read-only) | Read-only and per-space keys in the dashboard |
| 2 | Billing, credits, spend cap | All five | Partly (T13 billing, M2) | Add a hard monthly cap so free users never get a surprise bill |
| 2 | Filters on recall (metadata, time, agent) | Mem0, Zep, Supermemory | No | Upstream recall takes only query, session, step and limit today; add source, agent and date filters |
| 2 | Framework integrations | Mem0, Zep, Supermemory, AgentCore | No | LangGraph store adapter, Vercel AI SDK, OpenAI Agents SDK |
| 3 | Automatic extraction from conversations | Mem0, Zep, Supermemory, AgentCore | No | Optional: an extractor that proposes memories, each tagged with its source message |
| 3 | SSO, audit export, SOC 2, BYOK or VPC | All, enterprise tier only | No | Wait for a pilot to ask; SOC 2 Type I is already in the monetization plan |

Two items are common but optional for Trust: consolidation ("dreaming") and SaaS connectors. Both matter more if Trust targets chat personalization than legal and finance work.

## Where provenance differentiates

History alone is no longer a differentiator: Mem0 keeps per-memory history, Zep stamps every fact with validity dates, and Letta versions memory in git. What none of them do is tie a memory to the exact source document version it came from, react when that source changes, or record who relied on it. Zep's own docs say its validity dates do not establish that the source or the fact is true ([Zep facts](https://help.getzep.com/facts)).

| Trust capability | Closest competitor | Why it is different | How to package it in Cloud |
| --- | --- | --- | --- |
| Chain of custody to a source version | Zep links facts to episodes | Trust names the document and version ("engagement letter v3"), not a chat turn | Show custody in the memory explorer (T20) and in every recall response |
| Staleness when the source changes | Zep invalidates only when new data contradicts | Trust flags a memory the moment its source is revised, before anyone re-reads it | A "stale" filter in T20, a memory.stale webhook, and a stale count on the dashboard |
| Reliance logging | None | Shows which agent used which memory in which output, so a bad fact can be traced to every decision it touched | A reliance view per memory and per agent in T19's activity timeline |
| Supersession with history kept | Mem0 history, Letta git | Trust keeps the replaced memory and why it was replaced, linked to the new source | Version diff in T20 |
| Defensible export | Mem0 export builder | An export that carries custody and reliance is an audit artifact, not a backup | A "provenance report" per space as a paid feature for legal and finance |

The pitch that follows: other products help agents remember; Trust shows what an agent relied on and whether that is still true. Webhooks and export should ship with provenance in the payload, so even the table stakes carry the differentiator.

## Sources and caveats

Pages opened on 2026-11-28: [Mem0 pricing](https://mem0.ai/pricing), [Mem0 platform vs open source](https://docs.mem0.ai/platform/platform-vs-oss), [Mem0 memory filters](https://docs.mem0.ai/platform/features/v2-memory-filters), [Mem0 webhooks](https://docs.mem0.ai/platform/features/webhooks), [Zep pricing](https://www.getzep.com/pricing), [Zep facts](https://help.getzep.com/facts), [Letta pricing](https://docs.letta.com/pricing), [Letta memory and dreaming](https://docs.letta.com/configuration/memory), [Supermemory pricing](https://supermemory.ai/pricing), [Supermemory llms.txt](https://supermemory.ai/llms.txt), [LangMem launch post](https://www.langchain.com/blog/langmem-sdk-launch), [AWS AgentCore Memory](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/memory.html).

- "Not found" means it was not seen in the pages above, not that the product lacks it.
- Letta's ADE, AgentCore namespaces and EventBridge, and Zep's graph explorer come from search results and docs indexes, not pages read in full.
- Google's Vertex AI Memory Bank page redirected to a general agent platform page, so it is not in the table.
- Trust Cloud's column comes from project notes as of 2026-11-28. The recall filter row was checked against `src/scope.ts` (`recall(query, session, step, limit)`).
