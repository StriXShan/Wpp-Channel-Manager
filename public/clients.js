// Al elegir un plan modelo, completa los campos del cliente nuevo (se pueden retocar).
(function () {
  var sel = document.getElementById('plan-template');
  var form = document.getElementById('new-client');
  if (!sel || !form) return;
  sel.addEventListener('change', function () {
    var o = sel.selectedOptions[0];
    if (!o || !o.dataset.name) return;
    form.plan_name.value = o.dataset.name;
    form.plan_price.value = o.dataset.price;
    form.user_limit.value = o.dataset.users;
    form.extra_user_price.value = o.dataset.extra;
  });
})();
