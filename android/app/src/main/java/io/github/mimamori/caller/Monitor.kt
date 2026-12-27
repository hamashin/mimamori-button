package io.github.mimamori.caller

enum class Condition(val text: Int) {
    STARTING(R.string.state_starting), WAITING(R.string.state_waiting), CALLING(R.string.state_calling), MANUAL(R.string.state_manual),
    OFFLINE(R.string.state_offline), BAD_KEY(R.string.state_bad_key), NO_SETUP(R.string.state_no_setup), NOT_READY(R.string.state_not_ready),
}

/** 画面と通知に出す、今の様子 */
class Monitor {
    @Volatile var condition = Condition.STARTING
    @Volatile var lastOk: Long? = null
    @Volatile var status: PhoneStatus? = null
}
