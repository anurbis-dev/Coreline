# Forms

Every form in the web client uses one compact layout (P18). Build forms with the helpers below and the shared classes;
do not give a screen its own label and spacing rules.

## Layout

- **Label left, control right**: each row is a two-column grid; the label column is `--ct-form-label` wide (9.5rem,
  8rem in two-column forms), the control takes the rest.
- **Checkboxes** sit in the control column with their label beside them.
- **Hints** are one muted line under the control (`hintLine`); with a mouse a long hint is cut and shown whole on hover,
  touch screens wrap it.
- **Boxed sections** group rows: a thin frame with a small uppercase title on its border (`formSection`, or a
  `.ct-form__section` with a `.ct-form__section-head` row just inside the frame when the head has buttons, as the role
  rule cards do). Rows inside keep the controls aligned with the rows outside.
- **Wide rows** put the label above and the control across the form: lists, code, rule builders.
- **Two columns of fields** for long forms: `openForm` switches by itself from `COLUMNS_FROM` (9) short rows
  (`lib/form-layout.js`), or when asked with `columns: true`; wide rows and sections span both columns.
- **Dialogs size to their content** (`.ct-dialog--fit`, between 30rem and 44rem; 46rem to 60rem with two columns).
- **Phones** (below 40rem): every label goes back above its control, one column.
- Sizes come from the density tokens (`--ct-touch`, `--ct-text-*`), so a form on a mouse matches the grid's compact
  rows.

## Building a form

- A dialog form: `openForm({ title, fields, submit })` from `lib/form.js`. A field may set `wide: true` (label above),
  `section: true` (a custom editor in a boxed frame titled by its label), or be `type: "note"` (a paragraph across the
  form, such as a confirmation's text) or `type: "rows"` (a custom element whose children are rows of the form,
  built with `.ct-form__rows` and `formRow`). Code textareas are wide unless `wide: false`.
- A form beside a live preview: `openForm({ ..., aside })` puts the element beside the fields (under them on a phone)
  in a wider dialog; the widget editor uses it.
- A row in other markup: `formRow(label, control, { id, hint, wide })`. A section: `formSection(title, children)`.
- Containers: `.ct-form` is the grid of rows. `.ct-form__rows` is a wrapper whose children are rows of the enclosing
  form or section (`display: contents`), for an editor drawn as a group of rows. `.ct-form--columns` lays rows out in two
  columns.
- A group of checkboxes: `fieldset.ct-form__checks` with a `legend.ct-label`; the legend goes in the label column.
- Buttons of a page form (not a dialog): `div.ct-form__actions`, which lines them up with the controls.
