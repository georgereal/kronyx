def initials(name):
    """The first letters of a name."""
    return "".join(part[0].lower() for part in name.split())
