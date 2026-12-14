migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('_pb_users_auth_')
    if (!col.fields.getByName('must_change_password')) {
      const f = new BoolField({ name: 'must_change_password' })
      f.presentable = false
      col.fields.add(f)
    }
    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('_pb_users_auth_')
    col.fields.removeByName('must_change_password')
    app.save(col)
  },
)
