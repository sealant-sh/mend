---
title: Generate a feature map
description:
  Let an agent read a project, answer a few questions about how to organise it, change the outline,
  and get a map of its features.
sidebar:
  order: 1.6
---

A feature map shows what a project does: its features, grouped into areas, with the code, user
flows, state machines and tables behind each one. Anyone who can see the project can read it.
Project managers can generate and edit it.

Turn on **Feature map** under **Settings → Appearance → Experimental**, open the project and select
its **Feature map** tab. **Generate feature map** starts an ordinary session on your agent login, in
a new worktree, with automatic landing off. The agent reads the code and never edits it.

## How generation works

1. **Read the code.** The agent reads the repository, its `CODEOWNERS`, docs and decision records,
   API specs, routers and database schemas, and the pull requests merged in the last 90 days. It
   also reads Linear or Jira when the project is mapped to one. The panel beside the map lists each
   source as it is read. Nothing is asked yet.
2. **Questions.** The agent asks at most six questions, one at a time, and only about choices the
   code can't answer: what to leave out, how your team divides the repository, how big a feature is,
   and which APIs and queries to list. Each question shows the facts behind it and a recommended
   answer. Press Enter to accept it, pick another, write your own, or choose **Skip** to go with the
   recommendation. When a question is about how to divide the repository, the map shows the areas
   each answer would give.
3. **Outline.** The agent proposes areas and features. Drag a feature to another area, double-click
   a name to change it, or use a row's menu to move, merge, split or remove it. You can also say
   what to change. Nothing is mapped until you choose **Start mapping**.
4. **Mapping.** The agent maps the areas you accepted. Features appear on the map as they are saved.

The questions belong to the session, so you can answer them wherever you can answer an agent: beside
the map, in the session, under **Waiting on you**, on your phone, in T3 Code or in Slack. Answering
in one place settles the question everywhere. **Open session** goes to the session itself.

**Cancel generation…** in the panel's menu stops the session. If you cancel before mapping starts,
the map and its charter stay as they were.

## The map charter

Your answers are saved with the map as its charter. **Map charter** shows them.

- **Update from recent changes** follows the charter. It asks only when a change brings something
  the charter can't place, such as a new app.
- **Edit charter…** changes an answer by hand. The map stays as it is until the next update, which
  follows what you saved.
- **Re-grill structure…** runs the interview again, starting from the current answers. The agent
  asks again where the facts changed, and about any topic you pick, then rebuilds the map.
- **Rebuild from scratch**, in **Generate feature map**, asks everything afresh.

After a rebuild, **Undo** brings back the map you had before and its charter.

Maps made before the charter existed keep working. An update keeps their areas and asks nothing.
