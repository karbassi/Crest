#!/usr/bin/env bash
#MISE description="Run the fast offline repository checks: architecture, public source, licenses, Python 3.9 build scripts and release notes"
#MISE depends=["lint:architecture", "lint:public-source", "lint:python39", "audit:licenses", "notes:check"]
# The checks are its dependencies; this task adds nothing after them.
