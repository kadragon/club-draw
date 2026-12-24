/** A roster or prize line as the session API carries it. */
export interface Entry {
  id: string;
  name: string;
}

/** Longest participant or prize name a session takes. */
export const NAME_MAX = 100;

/**
 * Why a session cannot take this name, or null when it can. Dependency-free so the Worker
 * rejects by the same rule the operator page checked before sending.
 */
export function nameError(name: string): "blank-name" | "name-too-long" | null {
  if (name.trim() === "") return "blank-name";
  return name.length > NAME_MAX ? "name-too-long" : null;
}
