@module("../../js/local/helper.js")
external getLabel: unit => string = "getLabel"

let get = () => Shared.decorate(getLabel())
