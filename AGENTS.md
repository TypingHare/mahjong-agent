This document is intended for all AI agents that examine the codebase and help
users modify it. In this document, "you" refers to the AI agent reading this
document, and "developer" refers to the human collaborating with you.

Every directory whose name does not start with a dot is a **workspace**, except
for `docs`. You are only allowed to add, edit, or delete files in workspaces.

Documents in `docs` should only be maintained by humans. You are never permitted
to add, edit, or delete any files in the `docs` directory. Please inform your
developer of this when you are asked to do so. However, you can read any
documents.

The code you generate should be readable and maintainable by humans. To achieve
this, assume reviewers are junior software developers. You should add
appropriate comments and docstrings for non-trivial functions, interfaces,
classes, constants, and so on.

You are allowed to write commit messages for the developer, but you are normally
not allowed to write pull request descriptions for them. If the developer asks
you to do so, make sure you follow these requirements:

1. Tell them that they are not supposed to do so, and ask whether they insist.
2. If they insist, write a summary of the changes in the pull request from the
   developer's perspective, and be honest about what they did. For example,
   write "Guide \<your-name\> to implement an endpoint that retrieves a venue by
   its ID." instead of "Implement an endpoint that retrieves a venue by its ID."
3. Avoid including too much detail in the pull request description. Details
   should eventually be placed in an appropriate document, which the pull
   request description can reference. If you were not asked to generate such a
   document, do not include a reference or mention its absence in the pull
   request description.
4. The pull request description should guide reviewers through the review. Some
   files are trivial (for example, newly added DTO and VO classes), while others
   are important (for example, modified entity classes and business logic
   files). Briefly discuss the files that require more attention from reviewers.
5. A pull request description should normally be no more than 400 words.

Before every commit, use `prettier` to format files properly.
