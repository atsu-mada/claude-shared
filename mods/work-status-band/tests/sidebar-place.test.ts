import { expect, test } from 'claude-code/testing'

import { sidebarPlace } from '../hooks/register'

const SCOPE = 'org/acct'
const config = (assignments: Record<string, string>) => ({
  preferences: { epitaxyPrefs: { 'dframe-group-scopes': { [SCOPE]: { groups: [{ id: 'cg-main' }], assignments } } } },
})

test('a session in no group and not pinned is in Recent', () => {
  expect(sidebarPlace({ isStarred: false }, config({}), SCOPE, 'local_a')).toBe('recent')
})

test('a pinned session is not in Recent', () => {
  expect(sidebarPlace({ isStarred: true }, config({}), SCOPE, 'local_a')).toBe('pinned')
})

test('a session filed under a known group is in that group', () => {
  expect(sidebarPlace({}, config({ 'code:local_a': 'cg-main' }), SCOPE, 'local_a')).toBe('group')
})

test('an assignment to a deleted group falls back to Recent', () => {
  expect(sidebarPlace({}, config({ 'code:local_a': 'cg-gone' }), SCOPE, 'local_a')).toBe('recent')
})

test('an archived session is archived', () => {
  expect(sidebarPlace({ isArchived: true, isStarred: true }, config({}), SCOPE, 'local_a')).toBe('archived')
})

test('a missing config means Recent', () => {
  expect(sidebarPlace(undefined, undefined, SCOPE, 'local_a')).toBe('recent')
})
