import { invokeOnTarget } from "./remote/rpc";
import type { FileTabState } from "./types";

export type ProjectFileRef = Omit<FileTabState, "id">;
export type OpenProjectFile = (file: ProjectFileRef, permanent?: boolean) => void;
export interface DirectoryListing { entries: {name: string; directory: boolean}[]; total: number }
export interface FilePreview { kind: "markdown" | "code" | "image" | "pdf"; mime: string; content: string; truncated: boolean }

export function searchProjectFiles(peerId: string | null, root: string, query: string, artifactsOnly = false): Promise<string[]> {
  return invokeOnTarget(peerId, "project_file_search", { root, query, artifactsOnly }, 30_000);
}
export function listProjectFiles(file: ProjectFileRef, offset = 0): Promise<DirectoryListing> {
  return invokeOnTarget(file.peerId, "project_file_list", { root: file.root, path: file.path, offset });
}
export function readProjectFile(file: ProjectFileRef): Promise<FilePreview> {
  return invokeOnTarget(file.peerId, "project_file_read", { root: file.root, path: file.path }, 30_000);
}
