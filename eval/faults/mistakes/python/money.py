def rounded(value, how):
    return value.quantize(type(value)("0.01"), rounding=how)
