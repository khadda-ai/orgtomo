// A small invented org for the reader and snapshot tests: a freight desk with
// shipments and depots. Every file is written here as text, so that a test can
// read next to its assertion what the metadata says. Nothing in it comes from
// a real org.
import fs from 'node:fs';
import path from 'node:path';

const META = 'xmlns="http://soap.sforce.com/2006/04/metadata"';
const xml = (type, inner) => `<?xml version="1.0" encoding="UTF-8"?>\n<${type} ${META}>\n${inner.trim()}\n</${type}>\n`;

/** An Apex class or trigger with its meta file. */
export const apex = (name, body, { trigger = false } = {}) => ({
  [`${trigger ? 'triggers' : 'classes'}/${name}.${trigger ? 'trigger' : 'cls'}`]: `${body.trim()}\n`,
  [`${trigger ? 'triggers' : 'classes'}/${name}.${trigger ? 'trigger' : 'cls'}-meta.xml`]: xml(trigger ? 'ApexTrigger' : 'ApexClass', '    <apiVersion>62.0</apiVersion>\n    <status>Active</status>'),
});
export const customObject = (name, inner = '') => ({ [`objects/${name}/${name}.object-meta.xml`]: xml('CustomObject', `    <label>${name.replace(/__\w+$/, '').replace(/_/g, ' ')}</label>\n    <sharingModel>ReadWrite</sharingModel>\n${inner}`) });
export const field = (object, name, inner) => ({ [`objects/${object}/fields/${name}.field-meta.xml`]: xml('CustomField', `    <fullName>${name}</fullName>\n    <label>${name.replace(/__c$/, '').replace(/_/g, ' ')}</label>\n${inner}`) });
export const rule = (object, name, formula, active = true) => ({ [`objects/${object}/validationRules/${name}.validationRule-meta.xml`]: xml('ValidationRule', `    <fullName>${name}</fullName>\n    <active>${active}</active>\n    <errorConditionFormula>${formula}</errorConditionFormula>\n    <errorMessage>Not allowed.</errorMessage>`) });
export const flow = (name, inner) => ({ [`flows/${name}.flow-meta.xml`]: xml('Flow', `    <apiVersion>62.0</apiVersion>\n    <label>${name.replace(/_/g, ' ')}</label>\n${inner}`) });
export const permissionSet = (name, inner, kind = 'permissionset') => ({ [`${kind === 'mutingpermissionset' ? 'mutingpermissionsets' : kind === 'profile' ? 'profiles' : 'permissionsets'}/${name}.${kind}-meta.xml`]: xml(kind === 'profile' ? 'Profile' : kind === 'mutingpermissionset' ? 'MutingPermissionSet' : 'PermissionSet', `    <label>${name}</label>\n${inner}`) });
export const fieldPermission = (f, readable, editable) => `    <fieldPermissions>\n        <editable>${editable}</editable>\n        <field>${f}</field>\n        <readable>${readable}</readable>\n    </fieldPermissions>\n`;
export const objectPermission = (o, read, edit) => `    <objectPermissions>\n        <allowCreate>${edit}</allowCreate>\n        <allowDelete>false</allowDelete>\n        <allowEdit>${edit}</allowEdit>\n        <allowRead>${read}</allowRead>\n        <modifyAllRecords>false</modifyAllRecords>\n        <object>${o}</object>\n        <viewAllRecords>false</viewAllRecords>\n    </objectPermissions>\n`;
const connector = (tag, target) => `        <${tag}>\n            <targetReference>${target}</targetReference>\n        </${tag}>\n`;
const str = (v) => `<value>\n                <stringValue>${v}</stringValue>\n            </value>`;

// ------------------------------------------------------------------ objects and fields
const SCHEMA = {
  ...customObject('Shipment__c'),
  ...customObject('Depot__c'),
  ...customObject('Freight_Switch__mdt'),
  ...customObject('Freight_Limits__c', '    <customSettingsType>Hierarchy</customSettingsType>\n'),
  ...field('Shipment__c', 'Status__c', '    <type>Text</type>\n    <length>40</length>'),
  ...field('Shipment__c', 'Weight__c', '    <type>Number</type>\n    <precision>10</precision>\n    <scale>2</scale>'),
  ...field('Shipment__c', 'Cost__c', '    <type>Currency</type>'),
  ...field('Shipment__c', 'Priority__c', '    <type>Text</type>\n    <length>20</length>'),
  ...field('Shipment__c', 'Carrier_Note__c', '    <type>Text</type>\n    <length>255</length>'),
  ...field('Shipment__c', 'Depot__c', '    <referenceTo>Depot__c</referenceTo>\n    <relationshipName>Shipments</relationshipName>\n    <type>Lookup</type>'),
  // a formula that reads a field of the parent record
  ...field('Shipment__c', 'Depot_Region__c', '    <formula>Depot__r.Region__c</formula>\n    <type>Text</type>'),
  // a field of a package with the same local name as a field of the org
  ...field('Shipment__c', 'shipx__Status__c', '    <type>Text</type>\n    <length>40</length>'),
  ...field('Depot__c', 'Region__c', '    <type>Text</type>\n    <length>40</length>'),
  // the same field name on another object
  ...field('Depot__c', 'Status__c', '    <type>Text</type>\n    <length>40</length>'),
  ...field('Depot__c', 'Capacity__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>'),
  ...field('Freight_Switch__mdt', 'Enabled__c', '    <type>Checkbox</type>\n    <defaultValue>false</defaultValue>'),
  ...field('Freight_Limits__c', 'Max_Weight__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>'),
  ...field('Account', 'Freight_Tier__c', '    <type>Text</type>\n    <length>20</length>'),
  // a formula on a case that reads a field of its account
  ...field('Case', 'Freight_Tier_Of_Account__c', '    <formula>Account.Freight_Tier__c</formula>\n    <type>Text</type>'),
  ...rule('Shipment__c', 'Weight_Positive', 'AND(Weight__c &lt;= 0, $Setup.Freight_Limits__c.Max_Weight__c &gt; 0)'),
};

// ------------------------------------------------------------------ Apex
const APEX = {
  ...apex('ShipmentRules', `
public with sharing class ShipmentRules {
    public static Decimal chargeFor(Shipment__c s) {
        Decimal weight = s.Weight__c;
        return weight * 2;
    }
    public static void preview(Shipment__c s) {
        s.Priority__c = 'High';
    }
    public static void sketch() {
        Shipment__c tmp = new Shipment__c();
        tmp.Cost__c = 10;
    }
    public static void close(List<Shipment__c> rows) {
        for (Shipment__c s : rows) {
            if (s.Weight__c > 0) {
                s.Status__c = 'Closed';
            }
        }
        update rows;
    }
    public static List<Shipment__c> open(Id depotId) {
        return [SELECT Id, Weight__c, Depot__r.Region__c FROM Shipment__c WHERE Depot__c = :depotId];
    }
    public static List<Depot__c> withShipments() {
        return [SELECT Id, (SELECT Id, Status__c FROM Shipments__r) FROM Depot__c];
    }
    public static void closeDepot(Depot__c d) {
        d.Status__c = 'Closed';
        update d;
    }
}`),
  // nothing in this file touches a field: the names only appear in comments, in text and as plain local names
  ...apex('ParcelNotes', `
public class ParcelNotes {
    // Decimal w = s.Weight__c;
    /* s.Status__c = 'Lost';
       update s; */
    public static Integer twice(Integer weight) {
        Integer status = weight * 2;
        String note = 's.Carrier_Note__c = 1; update Shipment__c';
        return status;
    }
}`),
  ...apex('ShipmentHandler', `
public class ShipmentHandler {
    public static void stamp(List<Shipment__c> rows) {
        for (Shipment__c s : rows) {
            s.Priority__c = 'Normal';
        }
    }
}`),
  ...apex('DepotSyncJob', `
public class DepotSyncJob implements Queueable {
    private Set<Id> ids;
    public DepotSyncJob(Set<Id> ids) { this.ids = ids; }
    public void execute(QueueableContext ctx) {
        List<Depot__c> depots = [SELECT Id, Capacity__c FROM Depot__c LIMIT 10];
        for (Depot__c d : depots) { d.Capacity__c = 0; }
        update depots;
    }
}`),
  ...apex('ShipmentTrigger', `
trigger ShipmentTrigger on Shipment__c (before insert, before update, after update) {
    if (Trigger.isBefore) {
        for (Shipment__c s : Trigger.new) {
            s.Carrier_Note__c = 'checked';
        }
        ShipmentHandler.stamp(Trigger.new);
    }
    if (Trigger.isAfter) {
        System.enqueueJob(new DepotSyncJob(Trigger.newMap.keySet()));
    }
}`, { trigger: true }),
  ...apex('RateEngine', `
public class RateEngine {
    public static void apply(Shipment__c s) {
        if (Freight_Switch__mdt.getInstance('Rates').Enabled__c) {
            s.Cost__c = 5;
            update s;
        }
        Freight_Limits__c limits = Freight_Limits__c.getInstance();
        if (limits.Max_Weight__c > 10) {
            s.Priority__c = 'Bulk';
        }
    }
}`),
  ...apex('DynamicOps', `
public class DynamicOps {
    public static void run(String fieldName, String filter) {
        List<SObject> rows = Database.query('SELECT Id FROM Shipment__c WHERE ' + filter);
        Shipment__c s = new Shipment__c();
        s.put(fieldName, 'x');
        s.put('Status' + '__c', 'y');
        Type t = Type.forName('Rate' + 'Helper');
        MissingPlanner.plan(s);
    }
}`),
  ...apex('DepotService', 'public class DepotService {\n    public static void save(Depot__c d) { d.Region__c = \'North\'; update d; }\n}'),
  ...apex('ShipmentService', 'public class ShipmentService {\n    public static void save(Shipment__c s) { s.Status__c = \'Saved\'; update s; }\n}'),
  ...apex('IRouter', 'public interface IRouter {\n    void route(Shipment__c s);\n}'),
  ...apex('LandRouter', 'public class LandRouter implements IRouter {\n    public void route(Shipment__c s) { s.Carrier_Note__c = \'land\'; update s; }\n}'),
  ...apex('SeaRouter', 'public class SeaRouter implements IRouter {\n    public void route(Shipment__c s) { s.Carrier_Note__c = \'sea\'; }\n}'),
  ...apex('Notifier', 'public class Notifier {\n    @future\n    public static void later(Set<Id> ids) { }\n    public static void now(Set<Id> ids) { }\n}'),
  ...apex('RateHelper', 'public class RateHelper {\n    public static void rate() { }\n}'),
  // the class of a package: the org hands out its name and hides its body
  ...apex('shipx__RateHelper', '(hidden)'),
  ...apex('Dispatcher', `
public class Dispatcher {
    public static void both(Depot__c d, Shipment__c s) {
        DepotService.save(d);
        ShipmentService.save(s);
    }
    public static void go(IRouter r, Shipment__c s) {
        r.route(s);
    }
    public static void tell(Set<Id> ids) {
        Notifier.later(ids);
        Notifier.now(ids);
    }
    public static void rates() {
        shipx.RateHelper.rate();
        RateHelper.rate();
    }
}`),
  ...apex('Ping', 'public class Ping {\n    public static void hit(Integer n) { if (n > 0) { Pong.hit(n - 1); } }\n}'),
  ...apex('Pong', 'public class Pong {\n    public static void hit(Integer n) { Ping.hit(n); }\n}'),
  ...apex('ShipmentNotifier', 'public class ShipmentNotifier {\n    @InvocableMethod(label=\'Tell the depot\')\n    public static void tell(List<Id> ids) { }\n}'),
  ...apex('ShipmentRulesTest', `
@isTest
private class ShipmentRulesTest {
    @isTest
    static void closesOpenShipments() {
        Shipment__c s = new Shipment__c(Weight__c = 3, Status__c = 'Open');
        insert s;
        ShipmentRules.close(new List<Shipment__c>{ s });
        System.assertEquals('Closed', s.Status__c);
    }
}`),
};

// ------------------------------------------------------------------ flows
const startOf = ({ object = 'Shipment__c', type, record = 'CreateAndUpdate', first, extra = '' }) => `    <start>\n${first ? connector('connector', first) : ''}${extra}        <object>${object}</object>\n        <recordTriggerType>${record}</recordTriggerType>\n        <triggerType>${type}</triggerType>\n    </start>\n`;
const FLOWS = {
  // before save: one branch sets a field of the record being saved, the other only fills a variable
  ...flow('Shipment_Before_Save', `
    <assignments>
        <name>Set_Priority</name>
        <assignmentItems>
            <assignToReference>$Record.Priority__c</assignToReference>
            <operator>Assign</operator>
            ${str('High')}
        </assignmentItems>
    </assignments>
    <assignments>
        <name>Fill_Scratch</name>
        <assignmentItems>
            <assignToReference>scratch.Carrier_Note__c</assignToReference>
            <operator>Assign</operator>
            ${str('draft text')}
        </assignmentItems>
    </assignments>
    <decisions>
        <name>Is_Heavy</name>
${connector('defaultConnector', 'Fill_Scratch')}        <rules>
            <name>Heavy</name>
            <conditionLogic>and</conditionLogic>
            <conditions>
                <leftValueReference>$Record.Weight__c</leftValueReference>
                <operator>GreaterThan</operator>
                <rightValue>
                    <numberValue>100.0</numberValue>
                </rightValue>
            </conditions>
${connector('connector', 'Set_Priority').replace(/^ {8}/gm, '            ')}        </rules>
    </decisions>
    <formulas>
        <name>Became_Rush</name>
        <dataType>Boolean</dataType>
        <expression>{!$Record.Status__c} = &apos;Rush&apos; &amp;&amp; {!$Record__Prior.Status__c} &lt;&gt; &apos;Rush&apos;</expression>
    </formulas>
    <processType>AutoLaunchedFlow</processType>
${startOf({ type: 'RecordBeforeSave', first: 'Is_Heavy', extra: `        <filterLogic>and</filterLogic>\n        <filters>\n            <field>Status__c</field>\n            <operator>NotEqualTo</operator>\n            ${str('Closed')}\n        </filters>\n` })}    <status>Active</status>
    <triggerOrder>10</triggerOrder>
    <variables>
        <name>scratch</name>
        <dataType>SObject</dataType>
        <objectType>Shipment__c</objectType>
    </variables>`),
  // after save: a lookup with a fault path, a loop with an update inside, a subflow, an Apex action, two later paths, one loose element
  ...flow('Shipment_After_Save', `
    <actionCalls>
        <name>Tell_Depot</name>
        <actionName>ShipmentNotifier</actionName>
        <actionType>apex</actionType>
    </actionCalls>
    <actionCalls>
        <name>Call_Out_Later</name>
        <actionName>ShipmentNotifier</actionName>
        <actionType>apex</actionType>
    </actionCalls>
    <loops>
        <name>Each_Depot</name>
        <collectionReference>Get_Depots</collectionReference>
        <iterationOrder>Asc</iterationOrder>
${connector('nextValueConnector', 'Lower_Capacity')}${connector('noMoreValuesConnector', 'Run_Sub')}    </loops>
    <processType>AutoLaunchedFlow</processType>
    <recordCreates>
        <name>Log_Fault</name>
        <inputAssignments>
            <field>Carrier_Note__c</field>
            ${str('lookup failed')}
        </inputAssignments>
        <object>Shipment__c</object>
    </recordCreates>
    <recordLookups>
        <name>Get_Depots</name>
${connector('connector', 'Each_Depot')}${connector('faultConnector', 'Log_Fault')}        <filters>
            <field>Region__c</field>
            <operator>EqualTo</operator>
            ${str('North')}
        </filters>
        <object>Depot__c</object>
        <queriedFields>Capacity__c</queriedFields>
    </recordLookups>
    <recordUpdates>
        <name>Lower_Capacity</name>
${connector('connector', 'Each_Depot')}        <inputAssignments>
            <field>Capacity__c</field>
            <value>
                <numberValue>1.0</numberValue>
            </value>
        </inputAssignments>
        <object>Depot__c</object>
    </recordUpdates>
    <recordUpdates>
        <name>Remind_Later</name>
        <inputAssignments>
            <field>Status__c</field>
            ${str('Reminded')}
        </inputAssignments>
        <inputReference>$Record</inputReference>
    </recordUpdates>
    <recordUpdates>
        <name>Loose_Update</name>
        <inputAssignments>
            <field>Region__c</field>
            ${str('Nowhere')}
        </inputAssignments>
        <object>Depot__c</object>
    </recordUpdates>
${startOf({ type: 'RecordAfterSave', record: 'Update', first: 'Get_Depots', extra: `        <scheduledPaths>\n            <name>Two_Days_Later</name>\n${connector('connector', 'Remind_Later').replace(/^ {8}/gm, '            ')}            <offsetNumber>2</offsetNumber>\n            <offsetUnit>Days</offsetUnit>\n            <recordField>CreatedDate</recordField>\n            <timeSource>RecordField</timeSource>\n        </scheduledPaths>\n        <scheduledPaths>\n            <name>Right_After</name>\n${connector('connector', 'Call_Out_Later').replace(/^ {8}/gm, '            ')}            <pathType>AsyncAfterCommit</pathType>\n        </scheduledPaths>\n` })}    <status>Active</status>
    <subflows>
        <name>Run_Sub</name>
${connector('connector', 'Tell_Depot')}        <flowName>Shipment_Sub_A</flowName>
    </subflows>`),
  // two subflows that call each other
  ...flow('Shipment_Sub_A', '    <processType>AutoLaunchedFlow</processType>\n    <status>Active</status>\n    <subflows>\n        <name>To_B</name>\n        <flowName>Shipment_Sub_B</flowName>\n    </subflows>'),
  ...flow('Shipment_Sub_B', '    <processType>AutoLaunchedFlow</processType>\n    <status>Active</status>\n    <subflows>\n        <name>To_A</name>\n        <flowName>Shipment_Sub_A</flowName>\n    </subflows>'),
  // a draft: it writes a field, and it does not run
  ...flow('Shipment_Draft_Idea', `
    <assignments>
        <name>Set_Cost</name>
        <assignmentItems>
            <assignToReference>$Record.Cost__c</assignToReference>
            <operator>Assign</operator>
            <value>
                <numberValue>1.0</numberValue>
            </value>
        </assignmentItems>
    </assignments>
    <processType>AutoLaunchedFlow</processType>
${startOf({ type: 'RecordBeforeSave', first: 'Set_Cost' })}    <status>Draft</status>`),
  // two flows with the same trigger order value; the file of "B" is read first
  ...flow('B_Shipment_Order', `    <processType>AutoLaunchedFlow</processType>\n${startOf({ type: 'RecordBeforeSave' })}    <status>Active</status>\n    <triggerOrder>50</triggerOrder>`),
  ...flow('A_Shipment_Order', `    <processType>AutoLaunchedFlow</processType>\n${startOf({ type: 'RecordBeforeSave' })}    <status>Active</status>\n    <triggerOrder>50</triggerOrder>`),
  // a decision that asks a custom setting
  ...flow('Shipment_Limit_Check', `
    <assignments>
        <name>Mark_Bulk</name>
        <assignmentItems>
            <assignToReference>$Record.Priority__c</assignToReference>
            <operator>Assign</operator>
            ${str('Bulk')}
        </assignmentItems>
    </assignments>
    <decisions>
        <name>Limit_On</name>
        <rules>
            <name>On</name>
            <conditionLogic>and</conditionLogic>
            <conditions>
                <leftValueReference>$Setup.Freight_Limits__c.Max_Weight__c</leftValueReference>
                <operator>GreaterThan</operator>
                <rightValue>
                    <numberValue>0.0</numberValue>
                </rightValue>
            </conditions>
${connector('connector', 'Mark_Bulk').replace(/^ {8}/gm, '            ')}        </rules>
    </decisions>
    <processType>AutoLaunchedFlow</processType>
${startOf({ type: 'RecordBeforeSave', first: 'Limit_On' })}    <status>Active</status>
    <triggerOrder>70</triggerOrder>`),
};

// ------------------------------------------------------------------ what people see, and who may see it
const UI = {
  'lwc/shipmentCard/shipmentCard.js': "import { LightningElement } from 'lwc';\nimport STATUS from '@salesforce/schema/Shipment__c.Status__c';\nimport openFor from '@salesforce/apex/ShipmentRules.open';\nexport default class ShipmentCard extends LightningElement {\n    fields = [STATUS];\n    async more(name) {\n        const mod = await import('c/' + name);\n        return openFor({ depotId: this.depotId, mod });\n    }\n}\n",
  'lwc/shipmentCard/shipmentCard.js-meta.xml': xml('LightningComponentBundle', '    <apiVersion>62.0</apiVersion>\n    <isExposed>true</isExposed>'),
  // a Visualforce page: its controller is read, the merge fields in the page are not
  'pages/ShipmentPrint.page': '<apex:page standardController="Shipment__c">\n    <apex:outputText value="{!Shipment__c.Weight__c}"/>\n</apex:page>\n',
  'pages/ShipmentPrint.page-meta.xml': xml('ApexPage', '    <apiVersion>62.0</apiVersion>\n    <label>ShipmentPrint</label>'),
  'layouts/Shipment__c-Shipment Layout.layout-meta.xml': xml('Layout', '    <layoutSections>\n        <layoutColumns>\n            <layoutItems>\n                <behavior>Edit</behavior>\n                <field>Weight__c</field>\n            </layoutItems>\n        </layoutColumns>\n    </layoutSections>'),
  'reports/Freight.reportFolder-meta.xml': xml('ReportFolder', '    <name>Freight</name>'),
  'reports/Freight/Open_Shipments.report-meta.xml': xml('Report', '    <columns>\n        <field>Shipment__c.Weight__c</field>\n    </columns>\n    <columns>\n        <field>CUST_NAME</field>\n    </columns>\n    <filter>\n        <criteriaItems>\n            <column>Shipment__c.Status__c</column>\n            <operator>equals</operator>\n            <value>Open</value>\n        </criteriaItems>\n    </filter>\n    <format>Tabular</format>\n    <name>Open Shipments</name>\n    <reportType>CustomEntity$Shipment__c</reportType>'),
  'dashboards/Freight.dashboardFolder-meta.xml': xml('DashboardFolder', '    <name>Freight</name>'),
  'dashboards/Freight/Ops_Board.dashboard-meta.xml': xml('Dashboard', '    <leftSection>\n        <components>\n            <componentType>Table</componentType>\n            <report>Freight/Open_Shipments</report>\n        </components>\n        <components>\n            <componentType>Metric</componentType>\n            <report>Finance_Private/Margins</report>\n        </components>\n    </leftSection>\n    <title>Ops Board</title>'),
  'email/Freight.emailFolder-meta.xml': xml('EmailFolder', '    <name>Freight</name>'),
  'email/Freight/Shipment_Delayed.email': 'Hello,\n\nShipment status is now {!Shipment__c.Status__c}.\nNote from the carrier: {!Shipment__c.Carrier_Note__c}\n',
  'email/Freight/Shipment_Delayed.email-meta.xml': xml('EmailTemplate', '    <available>true</available>\n    <encodingKey>UTF-8</encodingKey>\n    <name>Shipment Delayed</name>\n    <style>none</style>\n    <subject>Delay for a shipment of {!Shipment__c.Weight__c} kg</subject>\n    <type>text</type>'),
  ...permissionSet('Freight_Agent', objectPermission('Shipment__c', true, true) + fieldPermission('Shipment__c.Cost__c', true, true) + fieldPermission('Shipment__c.Weight__c', true, true)),
  // gives the field and not the object
  ...permissionSet('Freight_Costs_Only', fieldPermission('Shipment__c.Cost__c', true, true)),
  ...permissionSet('Freight_Team_Muting', fieldPermission('Shipment__c.Cost__c', true, true), 'mutingpermissionset'),
  'permissionsetgroups/Freight_Team.permissionsetgroup-meta.xml': xml('PermissionSetGroup', '    <label>Freight Team</label>\n    <mutingPermissionSets>Freight_Team_Muting</mutingPermissionSets>\n    <permissionSets>Freight_Agent</permissionSets>\n    <status>Updated</status>'),
  // a profile file that says nothing about the shipment object or its fields
  ...permissionSet('Freight Basic', objectPermission('Depot__c', true, false), 'profile'),
  // a profile file that was retrieved with the shipment object: it says "no" in so many words
  ...permissionSet('Depot Clerk', objectPermission('Shipment__c', false, false) + fieldPermission('Shipment__c.Cost__c', false, false), 'profile'),
};

/** Every file of the invented org: path under the package folder -> text. */
export const FREIGHT = { ...SCHEMA, ...APEX, ...FLOWS, ...UI };

/** Write a set of files into a folder (the local source tree, or the folder that stands in for an org). The folder is emptied first. */
export function writeTree(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
}
/** Line (1-based) of the first line of a file in the set that holds the text. */
export const lineIn = (files, rel, text) => files[rel].split('\n').findIndex((l) => l.includes(text)) + 1;
