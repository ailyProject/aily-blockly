import assert from 'node:assert/strict'
import { indexCustomerProject } from './customer-project-baseline-case.mjs'

export function historyFieldPlans(document, visibleIds) {
  const visible = new Set(visibleIds)
  const blocks = [...indexCustomerProject(document).values()].filter(block => visible.has(block.id) &&
    block.type === 'math_number' && Number.isSafeInteger(block.fields?.NUM) && block.fields.NUM >= 0 && block.fields.NUM < 10000)
  assert.ok(blocks.length >= 2, 'History oracle needs two genuine distinct numeric blocks in the actual visible workspace')
  const plan = (block, increment) => ({ blockId: block.id, field: 'NUM', oldValue: block.fields.NUM, valueA: block.fields.NUM + increment })
  const activePage = document.pages.find(page => page.id === document.activePageId)
  const root = activePage?.content?.blocks?.blocks?.find(block => visible.has(block.id) &&
    Number.isSafeInteger(block.x ?? 0) && Number.isSafeInteger(block.y ?? 0))
  assert.ok(root, 'History layout oracle needs a real visible page root with integral coordinates')
  return { A: plan(blocks[0], 1), C: plan(blocks[1], 7), layout: { pageId: activePage.id, rootId: root.id, dx: 32, dy: 24 } }
}

export function historyExpectedDocument(document, plan, value) {
  const copy = structuredClone(document), block = indexCustomerProject(copy).get(plan.blockId)
  assert.ok(block && Object.hasOwn(block.fields ?? {}, plan.field))
  block.fields[plan.field] = value
  return copy
}

/** Compute the expectation from the persisted document without using live Blockly readback. */
export function historyExpectedLayout(document, plan) {
  const copy = structuredClone(document)
  const root = copy.pages.find(page => page.id === plan.pageId)?.content?.blocks?.blocks?.find(block => block.id === plan.rootId)
  assert.ok(root, 'Layout expectation must refer to a root in the original page')
  root.x = (root.x ?? 0) + plan.dx
  root.y = (root.y ?? 0) + plan.dy
  return copy
}

export function moveHistoryRoot(page, project, plan) {
  return page.evaluate(({ project, plan }) => {
    const editor = window.ng.getComponent(document.querySelector('app-blockly-editor'))
    if (editor.projectService.currentProjectPath !== project) throw Error('Unexpected project')
    const root = window.Blockly.getMainWorkspace().getBlockById(plan.rootId)
    if (!root || root.getParent()) throw Error('Original visible page root unavailable')
    root.moveBy(plan.dx, plan.dy)
  }, { project, plan })
}

/** Same original transaction identity; this does not authorize another publish. */
export function pendingHistoryStep(transactions) {
  const entries = transactions.filter(value => value.programNavigation && value.status !== 'committed')
  assert.equal(entries.length, 1, 'The isolated History run must own exactly one unfinished native transaction')
  const steps = entries[0].programNavigation.steps.filter(step => step.state === 'dispatched')
  assert.equal(steps.length, 1)
  assert.match(steps[0].request?.requestId ?? '', /^pub2-[0-9a-f-]{36}$/i)
  assert.ok(Number.isSafeInteger(steps[0].executorPid) && steps[0].executorPid > 0)
  return { transactionId: entries[0].id, requestId: steps[0].request.requestId, executorPid: steps[0].executorPid }
}
