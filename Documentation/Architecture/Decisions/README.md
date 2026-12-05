# Decision records

Each record keeps the non-obvious decisions behind one area of the build, engine and release tooling: what was decided, why, and the code that carries it out. Code that a reader could break without knowing the reason carries a one-line `ADR NNNN:` pointer to its record.

- [0001. Project tooling runs through mise](0001-mise-tooling.md)
- [0002. Chromium engine keys and hosts](0002-chromium-engine-keys-and-hosts.md)
- [0003. Hosted Chromium engine builds](0003-hosted-chromium-engine-builds.md)
- [0004. Chromium fork maintenance](0004-chromium-fork-maintenance.md)
- [0005. Prebuilt content filter](0005-prebuilt-content-filter.md)
- [0006. Versions and release notes come from git](0006-versioning-and-release-notes.md)
- [0007. Release workflows](0007-release-workflows.md)

A new record takes the next number and the same sections: Status, Context, Decisions (one heading per decision, ending with the code it applies to) and Consequences. When a decision changes, edit its record in the same pull request as the code.
