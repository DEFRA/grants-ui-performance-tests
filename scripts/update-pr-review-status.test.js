import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { getReviewStatus, run } from './update-pr-review-status.js'

describe('getReviewStatus', () => {
  it('marks drafts as Draft even when approved', () => {
    assert.equal(getReviewStatus({ isDraft: true, reviewDecision: 'APPROVED' }), 'Draft')
  })

  it('maps approval and changes requested', () => {
    assert.equal(getReviewStatus({ isDraft: false, reviewDecision: 'APPROVED' }), 'Approved')
    assert.equal(getReviewStatus({ isDraft: false, reviewDecision: 'CHANGES_REQUESTED' }), 'Changes requested')
  })

  it('maps missing and required reviews to Awaiting review', () => {
    for (const reviewDecision of [null, 'REVIEW_REQUIRED']) {
      assert.equal(getReviewStatus({ isDraft: false, reviewDecision }), 'Awaiting review')
    }
  })
})

describe('run', () => {
  let eventDirectory
  let previousEnv

  beforeEach(async () => {
    eventDirectory = await mkdtemp(join(tmpdir(), 'example-repo-project-review-'))
    const eventPath = join(eventDirectory, 'event.json')
    await writeFile(eventPath, JSON.stringify({ pull_request: { number: 42 } }))
    mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected GitHub request'))
    previousEnv = process.env
    process.env = {
      ...previousEnv,
      GRANTS_PROJECTS_TOKEN: 'test-token',
      GRANTS_ENABLEMENT_PROJECT_NUMBER: '7',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'pull_request_target',
      GITHUB_REPOSITORY: 'DEFRA/example-repo',
      GITHUB_API_URL: 'https://api.github.com'
    }
  })

  afterEach(async () => {
    process.env = previousEnv
    mock.restoreAll()
    await rm(eventDirectory, { recursive: true, force: true })
  })

  for (const [pendingReviewers, optionId] of [
    [[], 'changes'],
    [['another-reviewer'], 'changes'],
    [['original-reviewer'], 'awaiting']
  ]) {
    it(`sets ${optionId} with pending reviewers ${JSON.stringify(pendingReviewers)}`, async () => {
      const calls = mockGraphQL(
        projectResponse(),
        pullRequestResponse({
          reviewDecision: 'CHANGES_REQUESTED',
          reviewRequests: { nodes: pendingReviewers.map((login) => ({ requestedReviewer: { login } })) },
          latestOpinionatedReviews: {
            nodes: [{ state: 'CHANGES_REQUESTED', author: { login: 'original-reviewer' } }]
          }
        }),
        {}
      )

      await run()

      assert.equal(calls.length, 3)
      assert.deepEqual(calls[2].variables, {
        projectId: 'project-id',
        itemId: 'item-id',
        fieldId: 'status-id',
        value: { singleSelectOptionId: optionId }
      })
    })
  }

  for (const state of ['CLOSED', 'MERGED']) {
    it(`skips Project writes when the PR is ${state}`, async () => {
      const calls = mockGraphQL(projectResponse(), pullRequestResponse({ state }))

      await run()

      assert.equal(calls.length, 2)
    })
  }

  it('backfills across pages and skips a PR merged during the run', async () => {
    process.env.GITHUB_EVENT_NAME = 'workflow_dispatch'
    delete process.env.GITHUB_EVENT_PATH
    const calls = mockGraphQL(
      openPage(42, 'next-page'),
      openPage(43, null),
      projectResponse(),
      pullRequestResponse({ isDraft: true }),
      {},
      pullRequestResponse({ state: 'MERGED' })
    )

    await run()

    assert.match(calls[0].query, /states: \[OPEN\]/)
    assert.deepEqual(calls[0].variables, { owner: 'DEFRA', repo: 'example-repo', cursor: null })
    assert.equal(calls[1].variables.cursor, 'next-page')
    assert.equal(calls[3].variables.number, 42)
    assert.deepEqual(calls[4].variables.value, { singleSelectOptionId: 'draft' })
    assert.equal(calls[5].variables.number, 43)
    assert.equal(calls.length, 6)
  })

  it('fails when the Project number is unset', async () => {
    process.env.GRANTS_ENABLEMENT_PROJECT_NUMBER = ''

    await assert.rejects(run(), /GRANTS_ENABLEMENT_PROJECT_NUMBER must be a positive project number/)
  })

  it('fails before writing when the Status field is missing', async () => {
    const calls = mockGraphQL(projectResponse([]))

    await assert.rejects(run(), /Project is missing the single-select field "Status"/)

    assert.equal(calls.length, 1)
  })

  it('adds a missing item before writing its status and author', async () => {
    const calls = mockGraphQL(
      projectResponse([statusField, { id: 'author-id', name: 'PR Author', dataType: 'TEXT' }]),
      pullRequestResponse({ author: { login: 'example-author' }, projectItems: { nodes: [] } }),
      { addProjectV2ItemById: { item: { id: 'new-item-id' } } },
      {},
      {}
    )

    await run()

    assert.match(calls[2].query, /addProjectV2ItemById/)
    assert.deepEqual(calls[3].variables, {
      projectId: 'project-id',
      itemId: 'new-item-id',
      fieldId: 'status-id',
      value: { singleSelectOptionId: 'approved' }
    })
    assert.deepEqual(calls[4].variables, {
      projectId: 'project-id',
      itemId: 'new-item-id',
      fieldId: 'author-id',
      value: { text: 'example-author' }
    })
    assert.equal(calls.length, 5)
  })
})

function mockGraphQL(...responses) {
  const calls = []
  globalThis.fetch.mock.mockImplementation(async (_url, { body }) => {
    const data = responses[calls.length]
    calls.push(JSON.parse(body))
    assert(data, 'Unexpected GraphQL call')
    return { ok: true, status: 200, json: async () => ({ data }) }
  })
  return calls
}

const statusField = {
  id: 'status-id',
  name: 'Status',
  options: [
    { id: 'draft', name: 'Draft' },
    { id: 'awaiting', name: 'Awaiting review' },
    { id: 'changes', name: 'Changes requested' },
    { id: 'approved', name: 'Approved' }
  ]
}

function projectResponse(nodes = [statusField]) {
  return { organization: { projectV2: { id: 'project-id', fields: { nodes } } } }
}

function pullRequestResponse(overrides) {
  return {
    repository: {
      pullRequest: {
        id: 'pull-request-id',
        isDraft: false,
        state: 'OPEN',
        reviewDecision: 'APPROVED',
        projectItems: { nodes: [{ id: 'item-id', project: { id: 'project-id' } }] },
        ...overrides
      }
    }
  }
}

function openPage(number, endCursor) {
  return {
    repository: { pullRequests: { nodes: [{ number }], pageInfo: { hasNextPage: Boolean(endCursor), endCursor } } }
  }
}
