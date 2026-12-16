import { RagError } from './errors.js';
import type { Access, Acl, Filter } from './types.js';

// An ACL is stored as one list of principals, so "public, or my user, or one of my groups"
// is a single any-of filter that every vector store can run inside the query.

/** Metadata key holding the principals allowed to read a chunk. */
export const ACL_KEY = 'acl';
const PUBLIC = 'public';

function ids(list: string[] | undefined, what: string): string[] {
  for (const id of list ?? []) {
    if (typeof id !== 'string' || !id) throw new RagError('INVALID_INPUT', `${what} must be non-empty strings`);
  }
  return list ?? [];
}

export function aclToPrincipals(acl: Acl): string[] {
  if (acl === 'public') return [PUBLIC];
  const principals = [
    ...ids(acl.users, 'ACL users').map((u) => `user:${u}`),
    ...ids(acl.groups, 'ACL groups').map((g) => `group:${g}`),
  ];
  return [...new Set(principals)].sort();
}

/** Matches chunks the caller may read. Chunks without an ACL never match. */
export function accessFilter(access: Access): Filter {
  return {
    must: {
      [ACL_KEY]: [
        PUBLIC,
        ...ids(access.userId === undefined ? [] : [access.userId], 'access.userId').map((u) => `user:${u}`),
        ...ids(access.groups, 'access.groups').map((g) => `group:${g}`),
      ],
    },
  };
}
