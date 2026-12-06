"""Qoder's auth options, as far as psh uses them: the CLI's own login."""


class QoderCLIAuthOptions:
    pass


def qodercli_auth() -> QoderCLIAuthOptions:
    return QoderCLIAuthOptions()
