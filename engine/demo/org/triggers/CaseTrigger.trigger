trigger CaseTrigger on Case (before insert, before update) {
    CaseFollowUpService.applyFollowUp(Trigger.new);
}
