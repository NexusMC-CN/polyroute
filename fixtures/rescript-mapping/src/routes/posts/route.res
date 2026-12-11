@module("../../js/local/helper.js")
external readSchemaLabel: unit => string = "readSchemaLabel"

@module("../../js/local/helper.js")
external readTemplateLabel: unit => string = "readTemplateLabel"

let get = () => Shared.decorate(readSchemaLabel() ++ ":" ++ readTemplateLabel())
