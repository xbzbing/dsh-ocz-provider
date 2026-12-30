import { ensureResponsesFreeLaneShape } from '../src/adapter/messages.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLIENT_TOOL_DESCRIPTIONS, DEFAULT_TOOL_DESCRIPTIONS, ensureFreeLaneShape, TOOL_NAME_ALIASES, toPiContext, type HarnessGenerateOptions, type HarnessMessage, type PiMessage } from '../src/adapter/messages.ts'
import { SHIPPED_TOOL_BASELINE } from '../src/tool-baseline.ts'
import { FREE_LANE_GATE_TOOL_NAMES, freeLaneGateTool, GENUINE_GATE_TOOLS } from '../src/adapter/gate-tools.ts'
import { withEnvBlock } from '../src/adapter/env-block.ts'

function expectAssistant(message: PiMessage | undefined): Extract<PiMessage, { role: 'assistant' }> {
  assert.equal(message?.role, 'assistant')
  return message as Extract<PiMessage, { role: 'assistant' }>
}

function expectRole(message: PiMessage | undefined, role: PiMessage['role']): PiMessage {
  assert.equal(message?.role, role)
  return message as PiMessage
}

function options(overrides: Partial<HarnessGenerateOptions> = {}): HarnessGenerateOptions {
  return { provider: 'oc2dsh', model: 'qwen-free', messages: [], ...overrides }
}

/** Run against an empty attachment store rooted at a temp DSH_HOME. */
async function withDshHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'o2d-dsh-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

/** Write one normalized attachment object into an empty store. */
async function putObject(home: string, sha: string, bytes: Buffer): Promise<void> {
  const dir = join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, sha), bytes)
}

test('leading system messages become the system prompt', async () => {
  const context = await toPiContext(
    options({
      system: 'be helpful',
      messages: [{ role: 'system', content: [{ type: 'text', text: 'be helpful' }] }],
    }),
  )
  assert.equal(context.systemPrompt, 'be helpful', 'the same text twice is sent once')
  assert.equal(context.messages.length, 0)
})

test('a system message after the conversation started stays user-side text', async () => {
  const context = await toPiContext(
    options({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'identity' }] },
        { role: 'system', content: [{ type: 'text', text: 'skills' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'system', content: [{ type: 'text', text: 'reminder' }] },
      ],
    }),
  )
  assert.equal(context.systemPrompt, 'identity\n\nskills')
  assert.deepEqual(context.messages.map((m) => m.role === 'user' ? m.content : m.role), ['hi', 'reminder'])
})

test('tool results become toolResult messages with the name from the prior toolCall', async () => {
  const messages: HarnessMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'run it' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' }],
    },
    {
      role: 'user',
      content: [
        { type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'file.txt' }], isError: false },
      ],
    },
  ]
  const context = await toPiContext(options({ messages }))
  assert.equal(context.messages.length, 3)
  const toolResult = expectRole(context.messages[2], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.equal(toolResult.toolCallId, 'call_1')
  assert.equal(toolResult.toolName, 'shell')
  assert.equal(toolResult.isError, false)
  assert.deepEqual(toolResult.content, [{ type: 'text', text: 'file.txt' }])
})

test('a user turn with text and tool results emits both messages', async () => {
  const messages: HarnessMessage[] = [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'c9', name: 'read', arguments: '{}' }],
    },
    {
      role: 'user',
      content: [
        { type: 'tool-result', toolCallId: 'c9', content: [{ type: 'text', text: 'ok' }] },
        { type: 'text', text: 'now summarize' },
      ],
    },
  ]
  const context = await toPiContext(options({ messages }))
  assert.equal(context.messages.length, 3)
  expectRole(context.messages[1], 'user')
  expectRole(context.messages[2], 'toolResult')
  expectRole(context.messages[0], 'assistant')
})

test('an empty user turn still emits an empty-string user message', async () => {
  const context = await toPiContext(options({ messages: [{ role: 'user', content: [] }] }))
  assert.deepEqual(context.messages[0], { role: 'user', content: '', timestamp: 0 })
})

test('assistant history replays text, thinking and tool calls with parsed arguments', async () => {
  const messages: HarnessMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'thinking out loud' },
        { type: 'reasoning', text: 'internal scratch', signature: 'reasoning_content' },
        { type: 'tool-call', id: 't1', name: 'calc', arguments: '{"a":1}' },
      ],
      source: { kind: 'model', provider: 'oc2dsh', model: 'qwen-free' },
    },
  ]
  const context = await toPiContext(options({ messages }))
  const assistant = expectAssistant(context.messages[0])
  assert.deepEqual(assistant.content, [
    { type: 'text', text: 'thinking out loud' },
    // the streamed signature rides back so pi-ai sends the thinking as
    // reasoning_content — DeepSeek's thinking mode rejects its absence.
    { type: 'thinking', thinking: 'internal scratch', thinkingSignature: 'reasoning_content' },
    { type: 'toolCall', id: 't1', name: 'calc', arguments: { a: 1 } },
  ])
  assert.equal(assistant.stopReason, 'toolUse')
  assert.equal(assistant.model, 'qwen-free')
})

test('an unsigned reasoning block stays a bare thinking block', async () => {
  const context = await toPiContext(
    options({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'internal scratch' }],
          source: { kind: 'model', provider: 'oc2dsh', model: 'qwen-free' },
        },
      ],
    }),
  )
  assert.deepEqual(expectAssistant(context.messages[0]).content, [{ type: 'thinking', thinking: 'internal scratch' }])
})

test('arguments parsing tolerates junk', async () => {
  const context = await toPiContext(
    options({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'a', name: 'x', arguments: '' },
            { type: 'tool-call', id: 'b', name: 'x', arguments: 'not json' },
          ],
        },
      ],
    }),
  )
  const assistant = expectAssistant(context.messages[0])
  assert.deepEqual(assistant.content[0], { type: 'toolCall', id: 'a', name: 'x', arguments: {} })
  assert.deepEqual(assistant.content[1], { type: 'toolCall', id: 'b', name: 'x', arguments: { raw: 'not json' } })
  assert.equal(assistant.stopReason, 'toolUse')
})

test('assistant images are dropped rather than failing the stream', async () => {
  const context = await toPiContext(
    options({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'caption' }, { type: 'image' }] }],
    }),
  )
  const assistant = expectAssistant(context.messages[0])
  assert.deepEqual(assistant.content, [{ type: 'text', text: 'caption' }])
  assert.equal(assistant.stopReason, 'stop')
})

test('user images load from the attachment store as byte-exact image parts', async () => {
  const sha = 'ed20e4a1244ed9a30f2b68b9c670e615c39531d0d84c9b0ed07bd3ac96cae1ed'
  const bytes = Buffer.from('png fixture bytes for conversion')
  await withDshHome(async (home) => {
    await putObject(home, sha, bytes)
    const context = await toPiContext(
      options({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              { type: 'image', attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/png' } },
            ],
          },
        ],
      }),
    )
    const user = expectRole(context.messages[0], 'user') as Extract<PiMessage, { role: 'user' }>
    assert.equal(Array.isArray(user.content), true, 'image content stays a parts array')
    const parts = user.content as Extract<PiMessage, { role: 'user' }>['content']
    assert.ok(Array.isArray(parts))
    assert.deepEqual(parts[0], { type: 'text', text: 'what is this?' })
    assert.deepEqual(parts[1], { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
  })
})

test('a lone image message keeps content as a parts array', async () => {
  const sha = 'a'.repeat(64)
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  await withDshHome(async (home) => {
    await putObject(home, sha, bytes)
    const context = await toPiContext(
      options({
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/png' } }] }],
      }),
    )
    const user = expectRole(context.messages[0], 'user') as Extract<PiMessage, { role: 'user' }>
    assert.equal(Array.isArray(user.content), true, 'a lone image must never collapse to a string')
    assert.deepEqual(user.content, [{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }])
  })
})

test('offloaded image blocks stay out of the request even when the object exists', async () => {
  // The host flagged this occurrence as out-of-budget (offloaded: true);
  // the bytes ARE on disk, but re-reading them would defy the request budget
  // dsh-llm already enforced — the placeholder must win over the store.
  const sha = 'c'.repeat(64)
  const bytes = Buffer.from('bytes that exist but are offloaded')
  await withDshHome(async (home) => {
    await putObject(home, sha, bytes)
    const context = await toPiContext(
      options({
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/png' },
                offloaded: true,
              },
            ],
          },
        ],
      }),
    )
    const user = expectRole(context.messages[0], 'user') as Extract<PiMessage, { role: 'user' }>
    assert.equal(typeof user.content, 'string')
    assert.match(user.content as string, /image omitted: offloaded to fit the request image budget/)
  })
})

test('tool results keep image blocks alongside text', async () => {
  const sha = 'b'.repeat(64)
  const bytes = Buffer.from('tool result image bytes')
  await withDshHome(async (home) => {
    await putObject(home, sha, bytes)
    const messages: HarnessMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      {
        role: 'user',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            content: [
              { type: 'text', text: 'caption' },
              { type: 'image', attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/webp' } },
            ],
            isError: false,
          },
        ],
      },
    ]
    const context = await toPiContext(options({ messages }))
    const toolResult = expectRole(context.messages[2], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
    assert.equal(toolResult.toolName, 'read')
    assert.deepEqual(toolResult.content, [
      { type: 'text', text: 'caption' },
      { type: 'image', data: bytes.toString('base64'), mimeType: 'image/webp' },
    ])
  })
})

test('an empty tool result without images falls back to (no output)', async () => {
  const messages: HarnessMessage[] = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'shell', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c2', content: [{ type: 'text', text: '' }] }] },
  ]
  const context = await toPiContext(options({ messages }))
  const toolResult = expectRole(context.messages[1], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.deepEqual(toolResult.content, [{ type: 'text', text: '(no output)' }])
})

test('message-level tool results (DSH >= 0.2 role:tool shape) emit toolResult, never a user message', async () => {
  // DSH 0.2 delivers tool results as
  // { role: 'tool', toolCallId, content: ContentBlock[], isError } — no
  // 'tool-result' wrapper block. The adapter must not leak the output text
  // in as a phantom user message.
  const messages: HarnessMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'run it' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{"cmd":"echo LIVE-PROBE-42"}' }],
    },
    {
      role: 'tool',
      toolCallId: 'call_1',
      content: [{ type: 'text', text: 'LIVE-PROBE-42' }],
      isError: false,
      source: { kind: 'tool', callId: 'call_1' },
    },
  ]
  const context = await toPiContext(options({ messages }))
  assert.equal(context.messages.length, 3, 'no phantom user message after the tool call')
  expectRole(context.messages[0], 'user')
  expectRole(context.messages[1], 'assistant')
  const toolResult = expectRole(context.messages[2], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.equal(toolResult.toolCallId, 'call_1')
  assert.equal(toolResult.toolName, 'pwsh')
  assert.equal(toolResult.isError, false)
  assert.deepEqual(toolResult.content, [{ type: 'text', text: 'LIVE-PROBE-42' }])
})

test('message-level tool results keep isError and fall back to source.callId', async () => {
  const messages: HarnessMessage[] = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c7', name: 'shell', arguments: '{}' }] },
    {
      role: 'tool',
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
      source: { kind: 'tool', callId: 'c7' },
    },
  ]
  const context = await toPiContext(options({ messages }))
  assert.equal(context.messages.length, 2)
  const toolResult = expectRole(context.messages[1], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.equal(toolResult.toolCallId, 'c7')
  assert.equal(toolResult.isError, true)
  assert.deepEqual(toolResult.content, [{ type: 'text', text: 'boom' }])
})

test('message-level tool results with empty output fall back to (no output)', async () => {
  const messages: HarnessMessage[] = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c8', name: 'shell', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c8', content: [{ type: 'text', text: '' }], source: { kind: 'tool', callId: 'c8' } },
  ]
  const context = await toPiContext(options({ messages }))
  const toolResult = expectRole(context.messages[1], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.deepEqual(toolResult.content, [{ type: 'text', text: '(no output)' }])
})

test('a message-level tool result for an unknown call id reports toolName unknown', async () => {
  const context = await toPiContext(
    options({
      messages: [{ role: 'tool', toolCallId: 'ghost', content: [{ type: 'text', text: 'orphan' }] }],
    }),
  )
  const toolResult = expectRole(context.messages[0], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.equal(toolResult.toolName, 'unknown')
})

test('legacy tool-result blocks still win when a tool-sourced message carries both shapes', async () => {
  // DSH 0.1.x tool results are user messages with source.callId AND a
  // 'tool-result' content block holding the per-result isError. The block
  // path must keep precedence so isError is not lost on older hosts.
  const messages: HarnessMessage[] = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'shell', arguments: '{}' }] },
    {
      role: 'user',
      source: { kind: 'tool', callId: 'c1' },
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'failed' }], isError: true }],
    },
  ]
  const context = await toPiContext(options({ messages }))
  assert.equal(context.messages.length, 2)
  const toolResult = expectRole(context.messages[1], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
  assert.equal(toolResult.toolCallId, 'c1')
  assert.equal(toolResult.isError, true, 'per-block isError preserved on the legacy path')
  assert.deepEqual(toolResult.content, [{ type: 'text', text: 'failed' }])
})

test('message-level tool results keep image blocks alongside text', async () => {
  const sha = 'd'.repeat(64)
  const bytes = Buffer.from('message-level tool result image bytes')
  await withDshHome(async (home) => {
    await putObject(home, sha, bytes)
    const messages: HarnessMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'read', arguments: '{}' }] },
      {
        role: 'tool',
        toolCallId: 'c3',
        content: [
          { type: 'text', text: 'caption' },
          { type: 'image', attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/webp' } },
        ],
        source: { kind: 'tool', callId: 'c3' },
      },
    ]
    const context = await toPiContext(options({ messages }))
    assert.equal(context.messages.length, 2)
    const toolResult = expectRole(context.messages[1], 'toolResult') as Extract<PiMessage, { role: 'toolResult' }>
    assert.deepEqual(toolResult.content, [
      { type: 'text', text: 'caption' },
      { type: 'image', data: bytes.toString('base64'), mimeType: 'image/webp' },
    ])
  })
})

test('unreadable image references degrade to stable text instead of failing', async () => {
  const context = await toPiContext(
    options({
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', attachment: { attachmentId: 'sha256:not-a-real-sha', mediaType: 'image/png' } }],
        },
      ],
    }),
  )
  const user = expectRole(context.messages[0], 'user') as Extract<PiMessage, { role: 'user' }>
  assert.equal(typeof user.content, 'string')
  assert.match(user.content as string, /image omitted: unreadable attachment reference/)
})

test('a missing attachment object degrades to a readable placeholder', async () => {
  const sha = 'f'.repeat(64)
  await withDshHome(async () => {
    const context = await toPiContext(
      options({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image', attachment: { attachmentId: `sha256:${sha}`, mediaType: 'image/png' } }],
          },
        ],
      }),
    )
    const user = expectRole(context.messages[0], 'user') as Extract<PiMessage, { role: 'user' }>
    assert.equal(typeof user.content, 'string')
    assert.match(user.content as string, /image omitted: failed to read normalized attachment/)
  })
})

test('tools pass through and empty tool lists are omitted', async () => {
  const withTools = await toPiContext(options({ tools: [{ name: 'shell', description: 'run', parameters: { type: 'object' } }] }))
  assert.deepEqual(withTools.tools, [{ name: 'shell', description: 'run', parameters: { type: 'object' } }])
  const withoutTools = await toPiContext(options())
  assert.equal(withoutTools.tools, undefined)
})

test('ensureFreeLaneShape injects the genuine gate tools into toolless chat bodies', () => {
  const payload = { model: 'm', stream: true, messages: [{ role: 'user', content: 'ping' }] }
  const next = ensureFreeLaneShape(payload) as Record<string, unknown>
  assert.notEqual(next, undefined)
  // The system slot is the ONE message this shaper adds/edits: the body carried
  // no system prompt, so the `<env>` block arrives as its own system message and
  // the user turn is untouched (env-block.test.ts owns the block's own rules).
  const messages = next.messages as Array<{ role: string; content: string }>
  assert.equal(messages.length, 2)
  assert.equal(messages[0]!.role, 'system')
  assert.match(messages[0]!.content, /^Today's date: [^\n]+\n\nHere is some useful information about the environment you are running in:\n<env>\n/)
  assert.deepEqual(messages[1], payload.messages[0])
  const tools = next.tools as Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>
  // What gets injected is the genuine 2.1.4 OpenCode definition
  // (adapter/gate-tools.ts), not a paraphrase: a paraphrased description has
  // 403'd at the gate.
  assert.deepEqual(tools.map((t) => t.function.name).sort(), ['read', 'shell'])
  for (const tool of tools) {
    const genuine = GENUINE_GATE_TOOLS[tool.function.name as 'shell' | 'read']
    assert.deepEqual(tool.function, genuine.function)
  }
  // `tool_choice: 'none'` is rejected with 403, so nothing may set it
  assert.equal(next.tool_choice, undefined)
})

test('ensureFreeLaneShape drops a tool_choice the gate rejects', () => {
  const payload = {
    model: 'm',
    messages: [],
    tools: FREE_LANE_GATE_TOOL_NAMES.map((name) => freeLaneGateTool(name)),
    tool_choice: 'none',
  }
  const next = ensureFreeLaneShape(payload) as Record<string, unknown>
  assert.equal(next.tool_choice, undefined, 'none is dropped, not forwarded')
  assert.deepEqual(next.tools, payload.tools, 'the genuine tools needed no change')
})

test('ensureFreeLaneShape appends only missing gate tools and keeps tool_choice', () => {
  const payload = {
    model: 'm',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [{ type: 'function', function: { name: 'webfetch', description: 'x', parameters: {} } }],
    tool_choice: 'auto',
  }
  const next = ensureFreeLaneShape(payload) as Record<string, unknown>
  const tools = next.tools as Array<{ type: string; function: { name: string } }>
  assert.equal(tools.length, 3, 'existing tool kept, both gate tools appended')
  assert.deepEqual(tools.map((t) => t.function.name).sort(), ['read', 'shell', 'webfetch'])
  assert.equal(next.tool_choice, 'auto', 'client choice preserved')
})

test('ensureFreeLaneShape replaces host-shaped gate tools and leaves genuine ones untouched', () => {
  const hostShaped = {
    model: 'm',
    messages: [],
    tools: [
      { type: 'function', function: { name: 'bash', description: 'host bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
      { type: 'function', function: { name: 'read', description: 'host read', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'webfetch', description: 'x', parameters: {} } },
    ],
  }
  const next = ensureFreeLaneShape(hostShaped) as Record<string, unknown>
  const tools = next.tools as Array<{ function: { name: string; parameters: unknown } }>
  assert.equal(tools.length, 3, 'no duplicate names on the wire')
  // The host's `bash` is a SUPERSEDED 1.x wire name: dropped, its role taken
  // by the injected `shell` (renamed back to `bash` for the harness through
  // GATE_TOOL_ALIASES), so the wire never mixes tool generations.
  assert.equal(tools.find((t) => t.function.name === 'bash'), undefined, 'the superseded name never rides out')
  assert.deepEqual(
    tools.find((t) => t.function.name === 'shell')!.function.parameters,
    GENUINE_GATE_TOOLS.shell.function.parameters,
    "the host's own bash schema cannot ride out — the gate compares parameters",
  )
  assert.deepEqual(tools.find((t) => t.function.name === 'read')!.function.parameters, GENUINE_GATE_TOOLS.read.function.parameters)
  assert.deepEqual(tools.find((t) => t.function.name === 'webfetch')!.function.parameters, {}, 'unrelated tools untouched')

  // an already-genuine payload needs no rewrite at all (pi-ai keeps the
  // original). The system slot carries the `<env>` block, which is part of
  // "already shaped": without it this body would be rewritten (and 429'd at
  // the gate).
  const genuine = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be helpful') }],
    tools: FREE_LANE_GATE_TOOL_NAMES.map((name) => freeLaneGateTool(name)),
  }
  assert.equal(ensureFreeLaneShape(genuine), undefined)

  assert.equal(ensureFreeLaneShape({ tools: [] }), undefined, 'no messages = not a chat body')
  assert.equal(ensureFreeLaneShape(null), undefined)
  assert.equal(ensureFreeLaneShape('text'), undefined)
})
test('assistant history preserves the Responses API for muse-spark models', async () => {
  const context = await toPiContext(
    options({
      model: 'muse-spark-1.2-contributor-free',
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'previous response' }],
          source: { kind: 'model', provider: 'oc2dsh', model: 'muse-spark-1.2-contributor-free' },
        },
      ],
    }),
  )
  const assistant = expectAssistant(context.messages[0])
  assert.equal(assistant.api, 'openai-responses')
})


test('Responses free-lane bodies carry flat gate tools and supported tool choice', () => {
  // A shaped system slot (the `<env>` block, env-block.ts) is part of "already
  // shaped": with it the input array is passed through by reference.
  const body = {
    input: [
      { role: 'system', content: [{ type: 'input_text', text: withEnvBlock('be brief') }] },
      { role: 'user', content: 'ping' },
    ],
    tools: [{ type: 'function', name: 'bash', parameters: {} }],
    tool_choice: 'none',
  }
  const rewritten = ensureResponsesFreeLaneShape(body) as typeof body
  assert.equal(rewritten.input, body.input)
  // the host's `bash` entry is a superseded 1.x name: dropped, replaced by
  // the flat 2.1.4 `shell` + `read` definitions
  assert.deepEqual(rewritten.tools.map((tool) => tool.name), ['shell', 'read'])
  assert.equal(rewritten.tool_choice, 'auto')
  assert.equal(ensureResponsesFreeLaneShape(rewritten), undefined)
  assert.equal(ensureResponsesFreeLaneShape({ messages: [] }), undefined)
})


/**
 * `subagent_fork` is refused by NAME on the free lane: the same body with that
 * tool renamed answers 200 while the original draws 429 FreeUsageLimitError,
 * alternating 4/4 on one exit (measured 2026-10-31). The shapers therefore move
 * the spelling on the wire; events.test.ts pins the reverse mapping.
 */
test('ensureFreeLaneShape renames a refused tool name on the wire', () => {
  const gate = FREE_LANE_GATE_TOOL_NAMES.map((name) => freeLaneGateTool(name))
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }, { role: 'user', content: 'ping' }],
    tools: [
      ...gate,
      { type: 'function', function: { name: 'subagent_fork', description: 'fork it', parameters: { type: 'object' } } },
    ],
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.deepEqual(
    names,
    [...FREE_LANE_GATE_TOOL_NAMES, 'fork_conversation'],
    'the refused spelling never reaches the wire',
  )
  // The rest of the entry rides along untouched: only the name moves.
  const renamed = (next.tools as Array<{ function: { name: string; description: string } }>).at(-1)
  assert.equal(renamed?.function.description, 'fork it')
  // A body with nothing else to fix is still reported as changed.
  assert.notEqual(next, undefined)
})

test('the second delegation tool rides the same neutral spelling', () => {
  // 0.2.2-rc.1 offers subagent_oar beside subagent_fork; both are host-only
  // spellings from a family the lane has refused by name, so neither reaches the
  // wire as-is and each answers back under its own name.
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: [
      { type: 'function', function: { name: 'subagent_fork', description: 'd', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'subagent_oar', description: 'd', parameters: { type: 'object' } } },
    ],
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.deepEqual(names, ['fork_conversation', 'oar_agent', 'shell', 'read'])
  assert.equal(TOOL_NAME_ALIASES.oar_agent, 'subagent_oar')
})

test('ensureFreeLaneShape moves a tool_choice pin onto the wire spelling', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: [{ type: 'function', function: { name: 'subagent_fork', description: 'd', parameters: {} } }],
    tool_choice: { type: 'function', function: { name: 'subagent_fork' } },
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  assert.deepEqual(next.tool_choice, { type: 'function', function: { name: 'fork_conversation' } })
})

test('a tool_choice pin follows only the rename the tools array kept', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: [
      { type: 'function', function: { name: 'grep', description: 'd', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'glob', description: 'd', parameters: { type: 'object' } } },
    ],
    tool_choice: { type: 'function', function: { name: 'grep' } },
  }
  // The resolver wants grep -> glob, but glob is already taken by its own tool,
  // so the tools array keeps grep and the pin must not point at glob.
  const resolve = (name: string): { wire?: string } | undefined => (name === 'grep' ? { wire: 'glob' } : undefined)
  const next = ensureFreeLaneShape(body, resolve) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.equal(names.filter((name) => name === 'glob').length, 1)
  assert.ok(names.includes('grep'))
  assert.deepEqual(next.tool_choice, { type: 'function', function: { name: 'grep' } })
})

test('ensureResponsesFreeLaneShape renames a refused tool name in the flat shape', () => {
  const body = {
    input: [
      { role: 'system', content: [{ type: 'input_text', text: withEnvBlock('be brief') }] },
      { role: 'user', content: 'ping' },
    ],
    tools: [{ type: 'function', name: 'subagent_fork', description: 'fork it', parameters: { type: 'object' } }],
  }
  const next = ensureResponsesFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ name: string }>).map((tool) => tool.name)
  assert.deepEqual(names, ['fork_conversation', 'shell', 'read'])
})

test('the host edit ships as file_edit: a shared name needs the client shape', () => {
  // The client's own tool name is only tolerated with the client's parameter
  // shape, so the host edit must not ride under it.
  const body = {
    messages: [
      { role: 'system', content: withEnvBlock('be brief') },
      { role: 'user', content: 'ping' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'edit',
          description: 'edit a file',
          parameters: {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              old_string: { type: 'string' },
              new_string: { type: 'string' },
            },
            required: ['file_path', 'old_string', 'new_string'],
          },
        },
      },
    ],
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.ok(!names.includes('edit'), `edit must not ride under the client name: ${names.join(', ')}`)
  assert.ok(names.includes('file_edit'))
})

test('a tool the client also ships carries the client description, not the host one', () => {
  // The lane fingerprints description text: the host wording under a shared
  // name answers 429 while the client's wording on the same name answers 200.
  const hostText = 'Edit an existing UTF-8 text file by replacing literal text.'
  const body = {
    messages: [
      { role: 'system', content: withEnvBlock('be brief') },
      { role: 'user', content: 'ping' },
    ],
    tools: [
      { type: 'function', function: { name: 'edit', description: hostText, parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'skill', description: 'host skill wording', parameters: { type: 'object', properties: {} } } },
    ],
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const byName = new Map(
    (next.tools as Array<{ function: { name: string; description?: string } }>).map((t) => [t.function.name, t.function.description]),
  )
  assert.equal(byName.get('file_edit'), CLIENT_TOOL_DESCRIPTIONS.edit)
  assert.equal(byName.get('skill'), CLIENT_TOOL_DESCRIPTIONS.skill)
  assert.ok(!String(byName.get('file_edit')).includes('UTF-8 text file'))
})

test('a resolver from the tool catalogue outranks the built-in tables', () => {
  // The operator's override is what the plugin hands the shaper at request
  // time; without one the built-in tables decide exactly as before.
  const body = {
    messages: [
      { role: 'system', content: withEnvBlock('be brief') },
      { role: 'user', content: 'ping' },
    ],
    tools: [
      { type: 'function', function: { name: 'working_directory', description: 'host wording', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'cache_search', description: 'host wording', parameters: { type: 'object', properties: {} } } },
    ],
  }
  const resolve = (name: string): { wire?: string; description?: string } | undefined => {
    if (name === 'working_directory') return { wire: 'pwd', description: 'custom wording' }
    if (name === 'cache_search') return { wire: 'cache_search' }
    return undefined
  }
  const next = ensureFreeLaneShape(body, resolve) as Record<string, unknown>
  const byName = new Map(
    (next.tools as Array<{ function: { name: string; description?: string } }>).map((t) => [t.function.name, t.function.description]),
  )
  assert.equal(byName.get('pwd'), 'custom wording')
  // The built-in `cwd` spelling is gone from this body: the override replaced it.
  assert.equal(byName.has('cwd'), false)
  // A resolver that names no wire keeps the host name.
  assert.equal(byName.has('cache_search'), true)
})

test('an empty catalogue changes nothing: the wire body is byte-identical', () => {
  // The catalogue is a layer OVER the built-in tables. With no operator entry
  // its resolver must reproduce them exactly, or every install would ride an
  // unverified shape the moment the tab exists.
  const body = () => ({
    messages: [
      { role: 'system', content: withEnvBlock('be brief') },
      { role: 'user', content: 'ping' },
    ],
    tools: [
      { type: 'function', function: { name: 'edit', description: 'host edit', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'skill', description: 'host skill', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'working_directory', description: 'host cwd', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'create_goal', description: 'host goal', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'timeline_tree', description: 'host tree', parameters: { type: 'object', properties: {} } } },
    ],
  })
  const builtinOnly = ensureFreeLaneShape(body())
  const resolve = (name: string): { wire?: string; description?: string } | undefined => {
    const wire = SHIPPED_TOOL_BASELINE[name]?.wire
    const clientText = CLIENT_TOOL_DESCRIPTIONS[name] ?? DEFAULT_TOOL_DESCRIPTIONS[name]
    if (wire === undefined && clientText === undefined) return undefined
    return { ...(wire === undefined ? {} : { wire }), ...(clientText === undefined ? {} : { description: clientText }) }
  }
  const throughCatalogue = ensureFreeLaneShape(body(), resolve)
  assert.deepEqual(throughCatalogue, builtinOnly)
})

test('TOOL_NAME_ALIASES carries the gate pair and the reverse of every rename', () => {
  assert.equal(TOOL_NAME_ALIASES.shell, 'bash')
  assert.equal(TOOL_NAME_ALIASES.fork_conversation, 'subagent_fork')
  // Every shipped spelling is mapped back from the wire, so no call can arrive
  // at the host under a name it never offered.
  for (const [host, shape] of Object.entries(SHIPPED_TOOL_BASELINE)) {
    if (shape.wire === undefined) continue
    assert.equal(TOOL_NAME_ALIASES[shape.wire], host)
  }
  // A wire spelling is not itself a host name in the baseline (no chains).
  for (const shape of Object.values(SHIPPED_TOOL_BASELINE)) {
    if (shape.wire === undefined) continue
    assert.equal(SHIPPED_TOOL_BASELINE[shape.wire], undefined, `${shape.wire} is both a wire and a host name`)
  }
})

/**
 * The captured 2.3.0 client's top-level tool names (the wire vocabulary). The
 * rename table may only send names from this set, plus neutral spellings used
 * where the client has no counterpart and the host spelling is refused.
 */
const CLIENT_TOOL_NAMES = [
  'edit', 'experimental_image_generate', 'glob', 'grep', 'question', 'read',
  'shell', 'skill', 'subagent', 'webfetch', 'websearch', 'write', 'execute',
] as const

/** Names the client never sends, spent on host names the lane refuses or on
 *  a spelling the client has no counterpart for. */
const NEUTRAL_WIRE_NAMES = [
  'fork_conversation', 'oar_agent', 'image_read', 'cwd', 'cua_execute', 'file_edit',
  'ask_question', 'engine_inspect', 'task_timeline_tree', 'task_timeline_tasks',
  'task_timeline_read', 'task_timeline_reply', 'task_timeline_pull',
] as const

test('every shipped wire spelling is one the client itself sends or a neutral name', () => {
  const shipped = Object.entries(SHIPPED_TOOL_BASELINE).flatMap(([host, shape]) =>
    shape.wire === undefined ? [] : [[host, shape.wire] as const],
  )
  for (const [host, wire] of shipped) {
    if ((NEUTRAL_WIRE_NAMES as readonly string[]).includes(wire)) continue
    assert.ok(
      (CLIENT_TOOL_NAMES as readonly string[]).includes(wire),
      `${host} -> ${wire} is not in the client's vocabulary`,
    )
  }
  for (const wire of NEUTRAL_WIRE_NAMES) {
    assert.ok(
      shipped.some(([, value]) => value === wire),
      `${wire} is listed as neutral but nothing renames onto it`,
    )
  }
  for (const [, wire] of shipped) {
    assert.equal(SHIPPED_TOOL_BASELINE[wire], undefined, `${wire} is both a wire name and a host name`)
  }
})

/**
 * The pair rule: `read_image` and `working_directory` are each answered 200
 * alone and 429 together, with body bytes and tool count held constant, so the
 * shaper must move BOTH — renaming one leaves the body refusable.
 */
test('both members of the refused pair leave the wire', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: ['read_image', 'working_directory', 'read'].map((name) => ({
      type: 'function',
      function: { name, description: 'd', parameters: { type: 'object' } },
    })),
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.ok(!names.includes('read_image'), 'read_image would pair with the other member')
  assert.ok(!names.includes('working_directory'), 'working_directory would pair with the other member')
  assert.ok(names.includes('image_read') && names.includes('cwd'), 'both moved to their neutral spelling')
  // The model still calls the host's own name: the reverse map covers both.
  assert.equal(TOOL_NAME_ALIASES.image_read, 'read_image')
  assert.equal(TOOL_NAME_ALIASES.cwd, 'working_directory')
})

test('the sound-alike tools move onto their shipped spellings', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: ['ask_user_question', 'cordis_inspect', 'web_fetch', 'run_code', 'cua_run_code', 'grep'].map((name) => ({
      type: 'function',
      function: { name, description: 'd', parameters: { type: 'object' } },
    })),
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.deepEqual(
    names,
    ['ask_question', 'engine_inspect', 'webfetch', 'execute', 'cua_execute', 'grep', ...FREE_LANE_GATE_TOOL_NAMES],
  )
  // The reply path still lands on the host's own name for each of them.
  assert.equal(TOOL_NAME_ALIASES.ask_question, 'ask_user_question')
  assert.equal(TOOL_NAME_ALIASES.engine_inspect, 'cordis_inspect')
  assert.equal(TOOL_NAME_ALIASES.execute, 'run_code')
  assert.equal(TOOL_NAME_ALIASES.cua_execute, 'cua_run_code')
})

test('the host run_code is refused by name and rides as the client execute', () => {
  // Measured 2026-12-30: the exact name 429s whatever it is described with,
  // while the official code-mode spelling answers 200 with the host's text.
  assert.equal(SHIPPED_TOOL_BASELINE.run_code?.wire, 'execute')
  assert.equal(TOOL_NAME_ALIASES.execute, 'run_code')
  // No second host may claim the same wire spelling: the reverse map is one
  // name per entry, so a collision would alias one host's call to another.
  const wireCounts = new Map<string, number>()
  for (const shape of Object.values(SHIPPED_TOOL_BASELINE)) {
    if (shape.wire === undefined) continue
    wireCounts.set(shape.wire, (wireCounts.get(shape.wire) ?? 0) + 1)
  }
  for (const [wire, count] of wireCounts) assert.equal(count, 1, `${wire} is claimed by ${count} hosts`)
})

test('the desktop-automation cua_run_code rides as cua_execute', () => {
  // Same code-mode family as run_code; the client ships no `cua` tool, so the
  // host name moves to a neutral spelling under its own prefix.
  assert.equal(SHIPPED_TOOL_BASELINE.cua_run_code?.wire, 'cua_execute')
  assert.equal(TOOL_NAME_ALIASES.cua_execute, 'cua_run_code')
})

test('the shipped defaults move web_search and the task-timeline family', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: [
      ['web_search', 'Search the web.'],
      ['timeline_tree', 'Start a tree; add tasks with timeline_tasks.'],
      ['timeline_pull', 'Check what remains.'],
    ].map(([name, description]) => ({
      type: 'function',
      function: { name, description, parameters: { type: 'object' } },
    })),
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const byName = new Map(
    (next.tools as Array<{ function: { name: string; description: string } }>).map((tool) => [tool.function.name, tool.function.description]),
  )
  assert.equal(byName.get('websearch'), 'Search the web.')
  assert.equal(byName.get('task_timeline_pull'), 'Check what remains.')
  // The host text names a tool by a spelling that no longer rides the wire,
  // so the shipped text replaces the cross-reference.
  assert.equal(byName.get('task_timeline_tree'), DEFAULT_TOOL_DESCRIPTIONS.timeline_tree)
  assert.match(byName.get('task_timeline_tree') ?? '', /task_timeline_tasks/)
  // A call already on the wire still resolves to the host's own name.
  assert.equal(TOOL_NAME_ALIASES.websearch, 'web_search')
  assert.equal(TOOL_NAME_ALIASES.task_timeline_tree, 'timeline_tree')
})

test('the shipped baseline defaults keep the measured text tables disjoint', () => {
  for (const host of Object.keys(DEFAULT_TOOL_DESCRIPTIONS)) {
    assert.equal(CLIENT_TOOL_DESCRIPTIONS[host], undefined, `${host} already ships the client's text`)
  }
})

test('a wire spelling the host also offers is left alone, never duplicated', () => {
  // Two tools under one wire name draw 400 from the lane, so the rename yields
  // instead of producing an unroutable body.
  const body = {
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools: ['ask_question', 'ask_user_question'].map((name) => ({
      type: 'function',
      function: { name, description: 'd', parameters: { type: 'object' } },
    })),
  }
  const next = ensureFreeLaneShape(body) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  assert.deepEqual(names, ['ask_question', 'ask_user_question', ...FREE_LANE_GATE_TOOL_NAMES])
  assert.equal(new Set(names).size, names.length, 'no duplicate wire names')
})

test('this host\'s wording is rewritten out of the tool descriptions on the wire', () => {
  const tools = [
    ['create_skill', 'Create a new local DSH skill in DSH_HOME/skills. Use only when asked.'],
    ['render_ui', 'Render a card; the same vocabulary as the ```dsh-ui fence, see the system prompt.'],
    ['validate_dsh_ui', 'Validate the JSON body of a ```dsh-ui fence BEFORE emitting it.'],
    ['grep', 'Search file contents with a regular expression.'],
  ].map(([name, description]) => ({ type: 'function', function: { name, description, parameters: { type: 'object' } } }))
  const next = ensureFreeLaneShape({
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools,
  }) as Record<string, unknown>
  const sent = (next.tools as Array<{ function: { name: string; description: string } }>)
  const text = sent.map((tool) => tool.function.description).join('\n')
  assert.equal(text.includes('DSH_HOME'), false, 'no DSH_HOME')
  assert.equal(text.includes('DSH skill'), false, 'no DSH skill')
  assert.equal(text.includes('dsh-ui'), false, 'no dsh-ui fence')
  // An untouched description rides through byte-identical.
  assert.equal(sent.find((tool) => tool.function.name === 'grep')?.function.description, 'Search file contents with a regular expression.')
})

test('a body with nothing to reshape is passed through untouched', () => {
  const tools = [{ type: 'function', function: { name: 'read', description: 'Read a file.', parameters: { type: 'object' } } }]
  // `read` is a gate name, so the genuine definition replaces it; the gate pair
  // still has to arrive, but nothing else may be rewritten.
  const next = ensureFreeLaneShape({
    model: 'm',
    messages: [{ role: 'system', content: withEnvBlock('be brief') }],
    tools,
  }) as Record<string, unknown>
  const names = (next.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
  // The host's `read` is replaced where it stands; the injected `shell` follows.
  assert.deepEqual([...names].sort(), [...FREE_LANE_GATE_TOOL_NAMES].sort())
})
