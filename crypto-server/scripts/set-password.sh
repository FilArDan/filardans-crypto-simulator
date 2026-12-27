#!/bin/bash
# Смена пароля аккаунта игры. Пароль не отображается и не попадает в историю.
# Использование: bash scripts/set-password.sh ИМЯ
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="${1:?Укажите имя аккаунта, например WARDEN}"
read -rsp "Новый пароль для $NAME (мин. 12 символов): " P1; echo
read -rsp "Ещё раз: " P2; echo
[ "$P1" = "$P2" ] || { echo "Пароли не совпали, ничего не изменено."; exit 1; }
[ "${#P1}" -ge 12 ] || { echo "Слишком короткий, ничего не изменено."; exit 1; }
printf '%s' "$P1" | node scripts/set-password.js "$NAME"
