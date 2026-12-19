def can_build(env, platform):
    # Editor-only: agent infrastructure never ships in export templates.
    return env.editor_build


def configure(env):
    if env["platform"] == "macos":
        env.Append(LINKFLAGS=["-framework", "WebKit"])


def get_doc_classes():
    return []


def get_doc_path():
    return "doc_classes"
