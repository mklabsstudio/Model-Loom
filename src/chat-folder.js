// The folder section a listed chat goes to. Listing a folder that is a git repository brings the chats of its
// worktrees too (the SDK lists a repository's worktrees together), and a chat goes to the folder it was listed for.
// A worktree that is a folder of the list itself (RMC-streams, a worktree of RMC) keeps its own chats: before, the one
// of the two used last took both folders' chats, and the other showed only its GPT chats.
export function listedChatFolder(cwd, listedFor, folders) {
  return cwd && folders.includes(cwd) ? cwd : listedFor;
}
