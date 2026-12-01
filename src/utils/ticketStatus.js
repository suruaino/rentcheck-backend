export const TICKET_STATUSES = ['open', 'acknowledged', 'in_progress', 'resolved', 'reopened']; // all valid statuses
export const TICKET_TRANSITIONS = {
  open: ['acknowledged'],
  acknowledged: ['in_progress'],
  in_progress: ['resolved'],
  resolved: ['reopened'],
  reopened: ['in_progress'],
}; // { status: [allowed successors] }
export function canTransition(from, to) {
  if (!TICKET_STATUSES.includes(from) || !TICKET_STATUSES.includes(to)) {
    return false;
  }
  const allowed = TICKET_TRANSITIONS[from];
  return !!allowed && allowed.includes(to);
}
