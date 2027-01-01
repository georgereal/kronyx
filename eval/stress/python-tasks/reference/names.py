def initials(name):
    """The first letters of a name."""
    return "".join(part[0].upper() for part in name.split())
