// the variables in the code that the module loader runs, `moduleLoaderTransform` creates the code

export const IMPORT = '__module_runner_import__'
export const DYNAMIC_IMPORT = '__module_runner_dynamic_import__'
// the names and getters of the local exports: `(name, getter, name, getter, …)`
export const EXPORTS = '__module_runner_exports__'
// `export *` of a declaration, the module loader links the names
export const EXPORT_ALL = '__module_runner_export_all__'
export const IMPORT_META = '__module_runner_import_meta__'
export const EXPORT_DEFAULT = '__module_runner_export_default__'
// the variable of each import is `__module_runner_import_<index>__`
export const IMPORT_VARIABLE_PREFIX = '__module_runner_import_'
