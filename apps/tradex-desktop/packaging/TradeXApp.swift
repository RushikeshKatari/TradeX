import AppKit
import Foundation
import QuartzCore

final class TradeXAnimatedButton: NSButton {
    private var hoverArea: NSTrackingArea?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.shadowColor = NSColor.systemTeal.cgColor
        layer?.shadowOffset = .zero
        layer?.shadowRadius = 0
        layer?.shadowOpacity = 0
    }

    required init?(coder: NSCoder) { super.init(coder: coder) }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea = hoverArea { removeTrackingArea(hoverArea) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        hoverArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        layer?.shadowRadius = 15
        layer?.shadowOpacity = 0.85
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        layer?.shadowRadius = 0
        layer?.shadowOpacity = 0
    }

    override func mouseDown(with event: NSEvent) {
        let press = CAKeyframeAnimation(keyPath: "transform.scale")
        press.values = [1.0, 0.94, 1.03, 1.0]
        press.keyTimes = [0, 0.35, 0.72, 1]
        press.duration = 0.28
        layer?.add(press, forKey: "tradex.press")
        super.mouseDown(with: event)
    }
}

private struct WalletStrategyControls {
    let enabled: NSButton
    let autoEntry: NSButton
}

private struct WalletMarketControls {
    let enabled: NSButton
    let strategies: [String: WalletStrategyControls]
    let optionViews: [NSView]
    let cap: NSTextField
    let allocation: NSTextField
    let requirements: NSTextField
    let autoDiscount: NSTextField
    let autoDiscountMode: NSPopUpButton
    let takeProfit: NSTextField
    let takeProfitMode: NSPopUpButton
    let stopLoss: NSTextField
    let stopLossMode: NSPopUpButton
}

@main
final class TradeXApp: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    private var window: NSWindow!
    private var backgroundLogoView: NSImageView!
    private var currentContainer: NSView?
    private var backend: Process?
    private var stateTimer: Timer?
    private var countdownTimer: Timer?
    private var scrapingSwitch: TradeXAnimatedButton!
    private var statusLabel: NSTextField!
    private var countdownLabel: NSTextField!
    private var alertStatusLabel: NSTextField!
    private var sectionControls: [String: NSButton] = [:]
    private var marketControls: [String: NSButton] = [:]
    private var alertSwitch: NSSwitch!
    private var alertBelow: NSTextField!
    private var alertAbove: NSTextField!
    private var soundPicker: NSPopUpButton!
    private var telegramEnabledControl: NSButton!
    private var telegramTokenField: NSSecureTextField!
    private var telegramBotIdentityField: NSTextField!
    private var telegramChatIDField: NSTextField!
    private var telegramClearTokenControl: NSButton!
    private var telegramLiveScanUpdatesControl: NSButton!
    private var telegramLiveScanIntervalPicker: NSPopUpButton!
    private var telegramLiveScanChatIDField: NSTextField!
    private var telegramStatusLabel: NSTextField!
    private var walletMainBalanceField: NSTextField!
    private var walletTotalBalance: Double = 100000
    private var walletReservedCapital: Double = 0
    private var walletStatusLabel: NSTextField!
    private var walletBalanceStatusLabel: NSTextField!
    private var walletMarketControls: [String: WalletMarketControls] = [:]
    private var walletTransferSource: NSPopUpButton!
    private var walletTransferTarget: NSPopUpButton!
    private var walletTransferAmount: NSTextField!
    private var walletTransferSourceBalanceLabel: NSTextField!
    private var walletTransferStatusLabel: NSTextField!
    private var walletTransferSlider: NSSlider!
    private var walletTransferInFlight = false
    private var autoTradeCooldownPicker: NSPopUpButton!
    private var pairHistoryWindowPicker: NSPopUpButton!
    private var autoEntryConfirmationPicker: NSPopUpButton!
    private var minimumTradeHoldPicker: NSPopUpButton!
    private var liveStrikesEachSidePicker: NSPopUpButton!
    private var lastUpdate: Date?
    private var refreshSeconds: Double = 2
    private var isScanning = false
    private var hasActiveFeed = false
    private var scrapingIsOn = false
    private var pendingSettings = false
    private var activeAlertKey = ""
    private var alertSoundTimer: Timer?
    private let port = 8766
    private let defaults = UserDefaults.standard

    private let sectionNames: [(String, String)] = [
        ("terminal", "Terminal & Pairs"), ("pnl", "Position PnL"),
        ("technical", "Technical Analysis"), ("gold_liquidity", "Gold Liquidity")
    ]
    private let marketNames: [(String, String)] = [
        ("NIFTY", "NIFTY"), ("SENSEX", "SENSEX"),
        ("GOLDM", "Gold Mini"), ("SILVERM", "Silver Mini"), ("CRUDEOILM", "Crude Oil Mini")
    ]

    static func main() {
        let app = NSApplication.shared
        let delegate = TradeXApp()
        app.delegate = delegate
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installStandardEditMenu()
        buildWindow()
        restoreControls()
        stateTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in self?.refreshState() }
        countdownTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in self?.updateCountdown() }
    }

    private func installStandardEditMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "Quit TradeX", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"))
        editMenu.addItem(NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z"))
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)
        NSApp.mainMenu = mainMenu
    }

    private func addLabel(_ title: String, x: CGFloat, y: CGFloat, width: CGFloat, size: CGFloat = 12, weight: NSFont.Weight = .regular) -> NSTextField {
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: size, weight: weight)
        label.frame = NSRect(x: x, y: y, width: width, height: max(18, size + 5))
        (currentContainer ?? window.contentView)?.addSubview(label)
        return label
    }

    private func addCheckbox(_ title: String, key: String, tag: Int, x: CGFloat, y: CGFloat, section: Bool) {
        let control = TradeXAnimatedButton(frame: NSRect(x: x, y: y, width: 250, height: 28))
        control.setButtonType(.switch)
        control.title = title
        control.target = self
        control.action = #selector(settingChanged(_:))
        control.contentTintColor = .white
        control.identifier = NSUserInterfaceItemIdentifier(key)
        control.tag = tag
        if section { sectionControls[key] = control } else { marketControls[key] = control }
        (currentContainer ?? window.contentView)?.addSubview(control)
    }

    private func addSeparator(y: CGFloat) {
        let line = NSBox(frame: NSRect(x: 24, y: y, width: 532, height: 1))
        line.boxType = .separator
        (currentContainer ?? window.contentView)?.addSubview(line)
    }

    private func walletModePicker(x: CGFloat, y: CGFloat) -> NSPopUpButton {
        let picker = NSPopUpButton(frame: NSRect(x: x, y: y, width: 70, height: 24), pullsDown: false)
        picker.addItems(withTitles: ["₹", "%"])
        picker.item(at: 0)?.tag = 0
        picker.item(at: 1)?.tag = 1
        picker.selectItem(at: 1)
        return picker
    }

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 600),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "TradeX"
        window.backgroundColor = NSColor(calibratedRed: 0.025, green: 0.045, blue: 0.085, alpha: 1)
        window.isOpaque = false
        window.hasShadow = true
        window.center()
        window.minSize = NSSize(width: 640, height: 600)
        window.maxSize = NSSize(width: 640, height: 600)

        if let content = window.contentView {
            content.wantsLayer = true
            content.layer?.backgroundColor = NSColor(calibratedRed: 0.025, green: 0.045, blue: 0.085, alpha: 1).cgColor
            let gradient = CAGradientLayer()
            gradient.frame = content.bounds
            gradient.colors = [NSColor(calibratedRed: 0.035, green: 0.075, blue: 0.14, alpha: 1).cgColor,
                               NSColor(calibratedRed: 0.018, green: 0.03, blue: 0.06, alpha: 1).cgColor]
            gradient.startPoint = CGPoint(x: 0, y: 1)
            gradient.endPoint = CGPoint(x: 1, y: 0)
            content.layer?.addSublayer(gradient)
            if let logo = Bundle.main.url(forResource: "TradeX-Logo-Source", withExtension: "png"),
               let image = NSImage(contentsOf: logo) {
                backgroundLogoView = NSImageView(frame: content.bounds.insetBy(dx: -100, dy: -130))
                backgroundLogoView.image = image
                backgroundLogoView.imageScaling = .scaleProportionallyUpOrDown
                backgroundLogoView.alphaValue = 0.28
                backgroundLogoView.wantsLayer = true
                backgroundLogoView.layer?.compositingFilter = "screenBlendMode"
                content.addSubview(backgroundLogoView, positioned: .below, relativeTo: nil)
            }
        }

        currentContainer = window.contentView
        addLabel("TradeX", x: 24, y: 545, width: 300, size: 23, weight: .bold)
        addLabel("Backend scraping", x: 26, y: 515, width: 235, size: 13, weight: .semibold)
        scrapingSwitch = TradeXAnimatedButton(frame: NSRect(x: 548, y: 500, width: 60, height: 60))
        scrapingSwitch.title = "⏻"
        scrapingSwitch.isBordered = false
        scrapingSwitch.font = .systemFont(ofSize: 27, weight: .semibold)
        scrapingSwitch.wantsLayer = true
        scrapingSwitch.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.16).cgColor
        scrapingSwitch.contentTintColor = .systemRed
        scrapingSwitch.target = self
        scrapingSwitch.action = #selector(toggleScraping(_:))
        window.contentView?.addSubview(scrapingSwitch)
        statusLabel = addLabel("Scraping is OFF", x: 26, y: 490, width: 510, size: 11)
        statusLabel.textColor = .secondaryLabelColor
        countdownLabel = addLabel("Price updates are paused", x: 26, y: 469, width: 510, size: 11, weight: .medium)
        countdownLabel.textColor = .systemTeal

        let tabs = NSTabView(frame: NSRect(x: 18, y: 68, width: 604, height: 386))
        tabs.tabViewType = .topTabsBezelBorder
        tabs.drawsBackground = false
        window.contentView?.addSubview(tabs)
        func page(_ title: String) -> NSView {
            let item = NSTabViewItem(identifier: title)
            item.label = title
            let view = NSView(frame: NSRect(x: 0, y: 0, width: 604, height: 356))
            view.wantsLayer = true
            view.layer?.backgroundColor = NSColor.clear.cgColor
            item.view = view
            tabs.addTabViewItem(item)
            return view
        }

        currentContainer = page("Sections & Markets")
        addLabel("Choose which parts of TradeX can fetch live data", x: 18, y: 315, width: 540, size: 12)
        addLabel("SECTIONS", x: 18, y: 272, width: 220, size: 11, weight: .bold)
        addCheckbox("Terminal & Pairs", key: "terminal", tag: 100, x: 18, y: 235, section: true)
        addCheckbox("Position PnL", key: "pnl", tag: 101, x: 300, y: 235, section: true)
        addCheckbox("Technical Analysis", key: "technical", tag: 102, x: 18, y: 200, section: true)
        addCheckbox("Gold Liquidity", key: "gold_liquidity", tag: 103, x: 300, y: 200, section: true)
        addSeparator(y: 166)
        addLabel("MARKETS", x: 18, y: 137, width: 220, size: 11, weight: .bold)
        addCheckbox("NIFTY", key: "NIFTY", tag: 200, x: 18, y: 100, section: false)
        addCheckbox("SENSEX", key: "SENSEX", tag: 201, x: 300, y: 100, section: false)
        addCheckbox("Gold Mini", key: "GOLDM", tag: 202, x: 18, y: 65, section: false)
        addCheckbox("Silver Mini", key: "SILVERM", tag: 203, x: 300, y: 65, section: false)
        addCheckbox("Crude Oil Mini", key: "CRUDEOILM", tag: 204, x: 18, y: 30, section: false)

        currentContainer = page("Trading")
        addLabel("AUTO-TRADE & REQUIREMENT HISTORY", x: 18, y: 315, width: 440, size: 11, weight: .bold)
        addLabel("Cooldown after each trade", x: 18, y: 275, width: 240, size: 11)
        autoTradeCooldownPicker = NSPopUpButton(frame: NSRect(x: 18, y: 240, width: 250, height: 26), pullsDown: false)
        autoTradeCooldownPicker.addItems(withTitles: ["5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "2 hours", "4 hours"])
        for (index, seconds) in [300, 600, 900, 1800, 3600, 7200, 14400].enumerated() { autoTradeCooldownPicker.item(at: index)?.tag = seconds }
        autoTradeCooldownPicker.target = self
        autoTradeCooldownPicker.action = #selector(tradingSettingsChanged(_:))
        currentContainer?.addSubview(autoTradeCooldownPicker)

        addLabel("Requirement / discount lookback", x: 310, y: 275, width: 260, size: 11)
        pairHistoryWindowPicker = NSPopUpButton(frame: NSRect(x: 310, y: 240, width: 250, height: 26), pullsDown: false)
        pairHistoryWindowPicker.addItems(withTitles: ["5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "2 hours", "4 hours"])
        for (index, seconds) in [300, 600, 900, 1800, 3600, 7200, 14400].enumerated() { pairHistoryWindowPicker.item(at: index)?.tag = seconds }
        pairHistoryWindowPicker.target = self
        pairHistoryWindowPicker.action = #selector(tradingSettingsChanged(_:))
        currentContainer?.addSubview(pairHistoryWindowPicker)

        addLabel("Auto-entry discount confirmation", x: 18, y: 195, width: 250, size: 11)
        autoEntryConfirmationPicker = NSPopUpButton(frame: NSRect(x: 18, y: 160, width: 250, height: 26), pullsDown: false)
        autoEntryConfirmationPicker.addItems(withTitles: ["1 second", "2 seconds", "3 seconds", "5 seconds", "10 seconds", "15 seconds", "30 seconds"])
        for (index, seconds) in [1, 2, 3, 5, 10, 15, 30].enumerated() { autoEntryConfirmationPicker.item(at: index)?.tag = seconds }
        autoEntryConfirmationPicker.target = self
        autoEntryConfirmationPicker.action = #selector(tradingSettingsChanged(_:))
        currentContainer?.addSubview(autoEntryConfirmationPicker)

        addLabel("Minimum trade holding time", x: 310, y: 195, width: 260, size: 11)
        minimumTradeHoldPicker = NSPopUpButton(frame: NSRect(x: 310, y: 160, width: 250, height: 26), pullsDown: false)
        minimumTradeHoldPicker.addItems(withTitles: ["Off", "5 seconds", "10 seconds", "15 seconds", "30 seconds", "1 minute", "2 minutes"])
        for (index, seconds) in [0, 5, 10, 15, 30, 60, 120].enumerated() { minimumTradeHoldPicker.item(at: index)?.tag = seconds }
        minimumTradeHoldPicker.target = self
        minimumTradeHoldPicker.action = #selector(tradingSettingsChanged(_:))
        currentContainer?.addSubview(minimumTradeHoldPicker)

        addLabel("Live option prices around ATM", x: 18, y: 120, width: 260, size: 11)
        liveStrikesEachSidePicker = NSPopUpButton(frame: NSRect(x: 18, y: 84, width: 250, height: 26), pullsDown: false)
        liveStrikesEachSidePicker.addItems(withTitles: ["±1 strike", "±2 strikes", "±3 strikes", "±4 strikes", "±5 strikes", "±7 strikes", "±10 strikes"])
        for (index, strikes) in [1, 2, 3, 4, 5, 7, 10].enumerated() { liveStrikesEachSidePicker.item(at: index)?.tag = strikes }
        liveStrikesEachSidePicker.target = self
        liveStrikesEachSidePicker.action = #selector(tradingSettingsChanged(_:))
        currentContainer?.addSubview(liveStrikesEachSidePicker)

        currentContainer = page("Alerts")
        addLabel("MIDPOINT ENTRY ALERT", x: 18, y: 315, width: 290, size: 11, weight: .bold)
        alertSwitch = NSSwitch(frame: NSRect(x: 520, y: 307, width: 50, height: 32))
        alertSwitch.target = self
        alertSwitch.action = #selector(alertSettingsChanged(_:))
        currentContainer?.addSubview(alertSwitch)

        addLabel("Range below midpoint (₹)", x: 18, y: 260, width: 220, size: 11)
        alertBelow = NSTextField(string: "20")
        alertBelow.frame = NSRect(x: 18, y: 228, width: 230, height: 26)
        alertBelow.delegate = self
        alertBelow.target = self
        alertBelow.action = #selector(alertSettingsChanged(_:))
        currentContainer?.addSubview(alertBelow)

        addLabel("Range above midpoint (₹)", x: 310, y: 260, width: 220, size: 11)
        alertAbove = NSTextField(string: "30")
        alertAbove.frame = NSRect(x: 310, y: 228, width: 230, height: 26)
        alertAbove.delegate = self
        alertAbove.target = self
        alertAbove.action = #selector(alertSettingsChanged(_:))
        currentContainer?.addSubview(alertAbove)

        addLabel("Alert sound", x: 18, y: 185, width: 180, size: 11)
        soundPicker = NSPopUpButton(frame: NSRect(x: 18, y: 150, width: 260, height: 28), pullsDown: false)
        soundPicker.addItems(withTitles: ["Classic chime", "Quick pulse", "Rising siren", "Soft bell"])
        soundPicker.target = self
        soundPicker.action = #selector(alertSettingsChanged(_:))
        currentContainer?.addSubview(soundPicker)
        addLabel("Alert preferences are saved with this app.", x: 18, y: 105, width: 500, size: 10).textColor = .secondaryLabelColor
        alertStatusLabel = addLabel("Midpoint alert: idle", x: 18, y: 78, width: 500, size: 11, weight: .medium)
        alertStatusLabel.textColor = .secondaryLabelColor

        currentContainer = page("Telegram")
        addLabel("TELEGRAM", x: 18, y: 330, width: 300, size: 15, weight: .bold)
        addLabel("Choose what TradeX sends and where it sends it.", x: 18, y: 307, width: 560, size: 11).textColor = .secondaryLabelColor

        telegramLiveScanUpdatesControl = NSButton(checkboxWithTitle: "Periodic live updates", target: nil, action: nil)
        telegramLiveScanUpdatesControl.frame = NSRect(x: 18, y: 273, width: 260, height: 24)
        telegramLiveScanUpdatesControl.contentTintColor = .white
        currentContainer?.addSubview(telegramLiveScanUpdatesControl)
        addLabel("Every", x: 350, y: 278, width: 45, size: 11)
        telegramLiveScanIntervalPicker = NSPopUpButton(frame: NSRect(x: 396, y: 274, width: 170, height: 26), pullsDown: false)
        telegramLiveScanIntervalPicker.addItems(withTitles: ["3 seconds", "5 seconds", "10 seconds", "15 seconds", "30 seconds", "45 seconds", "1 minute", "2 minutes", "5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "2 hours", "4 hours"])
        for (index, seconds) in [3, 5, 10, 15, 30, 45, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400].enumerated() { telegramLiveScanIntervalPicker.item(at: index)?.tag = seconds }
        currentContainer?.addSubview(telegramLiveScanIntervalPicker)

        addLabel("Live update chat ID", x: 18, y: 246, width: 260, size: 11)
        telegramLiveScanChatIDField = NSTextField(string: "")
        telegramLiveScanChatIDField.frame = NSRect(x: 18, y: 220, width: 548, height: 26)
        telegramLiveScanChatIDField.placeholderString = "Chat IDs separated by commas · -100..., -100..."
        currentContainer?.addSubview(telegramLiveScanChatIDField)

        telegramEnabledControl = NSButton(checkboxWithTitle: "Completed trade cards", target: nil, action: nil)
        telegramEnabledControl.frame = NSRect(x: 18, y: 188, width: 300, height: 24)
        telegramEnabledControl.contentTintColor = .white
        currentContainer?.addSubview(telegramEnabledControl)

        addSeparator(y: 168)
        addLabel("Bot API token", x: 18, y: 145, width: 250, size: 11)
        telegramClearTokenControl = NSButton(checkboxWithTitle: "Clear saved token", target: nil, action: nil)
        telegramClearTokenControl.frame = NSRect(x: 360, y: 141, width: 210, height: 22)
        telegramClearTokenControl.contentTintColor = .white
        currentContainer?.addSubview(telegramClearTokenControl)
        telegramTokenField = NSSecureTextField(frame: NSRect(x: 18, y: 117, width: 548, height: 26))
        telegramTokenField.placeholderString = "Paste BotFather token · saved token stays hidden"
        currentContainer?.addSubview(telegramTokenField)

        addLabel("Bot username or ID", x: 18, y: 91, width: 260, size: 11)
        telegramBotIdentityField = NSTextField(string: "")
        telegramBotIdentityField.frame = NSRect(x: 18, y: 61, width: 265, height: 26)
        telegramBotIdentityField.placeholderString = "@your_bot"
        currentContainer?.addSubview(telegramBotIdentityField)

        addLabel("Completed trade chat ID", x: 310, y: 91, width: 256, size: 11)
        telegramChatIDField = NSTextField(string: "")
        telegramChatIDField.frame = NSRect(x: 310, y: 61, width: 256, height: 26)
        telegramChatIDField.placeholderString = "Chat IDs separated by commas · -100..., -100..."
        currentContainer?.addSubview(telegramChatIDField)

        telegramStatusLabel = addLabel("Telegram settings have not been loaded.", x: 18, y: 39, width: 560, size: 10)
        telegramStatusLabel.textColor = .secondaryLabelColor

        let saveTelegramButton = TradeXAnimatedButton(frame: NSRect(x: 18, y: 4, width: 150, height: 30))
        saveTelegramButton.title = "Save settings"
        saveTelegramButton.target = self
        saveTelegramButton.action = #selector(saveTelegramSettingsClicked(_:))
        saveTelegramButton.isBordered = false
        saveTelegramButton.font = .systemFont(ofSize: 11, weight: .semibold)
        saveTelegramButton.contentTintColor = .systemTeal
        saveTelegramButton.layer?.backgroundColor = NSColor.systemTeal.withAlphaComponent(0.16).cgColor
        currentContainer?.addSubview(saveTelegramButton)

        let testLiveUpdateButton = TradeXAnimatedButton(frame: NSRect(x: 180, y: 4, width: 190, height: 30))
        testLiveUpdateButton.title = "Test live update"
        testLiveUpdateButton.target = self
        testLiveUpdateButton.action = #selector(sendTelegramLiveUpdateTestClicked(_:))
        testLiveUpdateButton.isBordered = false
        testLiveUpdateButton.font = .systemFont(ofSize: 11, weight: .semibold)
        testLiveUpdateButton.contentTintColor = .systemGreen
        testLiveUpdateButton.layer?.backgroundColor = NSColor.systemGreen.withAlphaComponent(0.14).cgColor
        currentContainer?.addSubview(testLiveUpdateButton)

        let testTelegramButton = TradeXAnimatedButton(frame: NSRect(x: 382, y: 4, width: 184, height: 30))
        testTelegramButton.title = "Test trade card"
        testTelegramButton.target = self
        testTelegramButton.action = #selector(sendTelegramTestCardClicked(_:))
        testTelegramButton.isBordered = false
        testTelegramButton.font = .systemFont(ofSize: 11, weight: .semibold)
        testTelegramButton.contentTintColor = .white
        testTelegramButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
        currentContainer?.addSubview(testTelegramButton)

        let walletTab = page("Wallet")
        let walletScroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 604, height: 356))
        walletScroll.hasVerticalScroller = true
        walletScroll.drawsBackground = false
        let walletDocument = NSView(frame: NSRect(x: 0, y: 0, width: 604, height: 1320))
        walletDocument.wantsLayer = true
        walletScroll.documentView = walletDocument
        walletTab.addSubview(walletScroll)
        currentContainer = walletDocument

        addLabel("PAPER WALLET", x: 18, y: 1283, width: 300, size: 15, weight: .bold)
        addLabel("Manage your paper balance, move funds between wallets, and control each strategy separately.", x: 18, y: 1257, width: 565, size: 11).textColor = .secondaryLabelColor
        addLabel("Main available (₹)", x: 18, y: 1217, width: 150, size: 12, weight: .medium)
        walletMainBalanceField = NSTextField(string: "100000")
        walletMainBalanceField.frame = NSRect(x: 170, y: 1212, width: 190, height: 27)
        walletMainBalanceField.isEditable = false
        walletMainBalanceField.isSelectable = true
        walletDocument.addSubview(walletMainBalanceField)
        let editBalanceButton = TradeXAnimatedButton(frame: NSRect(x: 372, y: 1211, width: 144, height: 29))
        editBalanceButton.title = "Edit balance"
        editBalanceButton.target = self
        editBalanceButton.action = #selector(editMainBalanceClicked(_:))
        editBalanceButton.isBordered = false
        editBalanceButton.contentTintColor = .systemTeal
        walletDocument.addSubview(editBalanceButton)
        walletBalanceStatusLabel = addLabel("Balance edits are saved to your paper wallet.", x: 18, y: 1193, width: 558, size: 9)
        walletBalanceStatusLabel.textColor = .secondaryLabelColor

        addLabel("Transfer funds", x: 18, y: 1174, width: 180, size: 11, weight: .semibold)
        walletTransferSource = NSPopUpButton(frame: NSRect(x: 18, y: 1138, width: 135, height: 27), pullsDown: false)
        walletTransferTarget = NSPopUpButton(frame: NSRect(x: 180, y: 1138, width: 135, height: 27), pullsDown: false)
        let transferWallets: [(String, String)] = [("MAIN", "Main"), ("NIFTY", "NIFTY"), ("SENSEX", "SENSEX"), ("GOLDM", "Gold Mini"), ("SILVERM", "Silver Mini"), ("CRUDEOILM", "Crude Oil Mini")]
        for (key, title) in transferWallets {
            walletTransferSource.addItem(withTitle: title)
            walletTransferSource.lastItem?.representedObject = key
            walletTransferTarget.addItem(withTitle: title)
            walletTransferTarget.lastItem?.representedObject = key
        }
        walletTransferSource.selectItem(at: 0)
        walletTransferTarget.selectItem(at: 1)
        walletTransferSource.target = self
        walletTransferSource.action = #selector(transferWalletSelectionChanged(_:))
        walletTransferTarget.target = self
        walletTransferTarget.action = #selector(transferWalletSelectionChanged(_:))
        walletDocument.addSubview(walletTransferSource)
        walletDocument.addSubview(walletTransferTarget)
        addLabel("to", x: 158, y: 1144, width: 18, size: 10).textColor = .secondaryLabelColor
        walletTransferAmount = NSTextField(string: "0")
        walletTransferAmount.frame = NSRect(x: 325, y: 1138, width: 82, height: 27)
        walletTransferAmount.delegate = self
        walletDocument.addSubview(walletTransferAmount)
        let transferButton = TradeXAnimatedButton(frame: NSRect(x: 416, y: 1137, width: 136, height: 29))
        transferButton.title = "Transfer funds"
        transferButton.target = self
        transferButton.action = #selector(transferWalletFunds(_:))
        transferButton.isBordered = true
        transferButton.contentTintColor = .systemTeal
        walletDocument.addSubview(transferButton)
        walletTransferSourceBalanceLabel = addLabel("Available to transfer: ₹0", x: 18, y: 1107, width: 550, size: 10, weight: .medium)
        walletTransferSourceBalanceLabel.textColor = .secondaryLabelColor
        walletTransferSlider = NSSlider(frame: NSRect(x: 18, y: 1077, width: 558, height: 22))
        walletTransferSlider.minValue = 0
        walletTransferSlider.maxValue = 0
        walletTransferSlider.isContinuous = true
        walletTransferSlider.target = self
        walletTransferSlider.action = #selector(transferWalletSliderChanged(_:))
        walletDocument.addSubview(walletTransferSlider)
        walletTransferStatusLabel = addLabel("Transfers sync with the dashboard when the backend is running.", x: 18, y: 1049, width: 558, size: 10)
        walletTransferStatusLabel.textColor = .secondaryLabelColor

        let walletNames = [
            ("NIFTY", "NIFTY"), ("SENSEX", "SENSEX"), ("GOLDM", "Gold Mini"),
            ("SILVERM", "Silver Mini"), ("CRUDEOILM", "Crude Oil Mini")
        ]
        let strategyNames = ["alpha", "beta", "gamma"]
        let strategyTitles = ["Alpha", "Beta", "Gamma"]
        for (marketIndex, market) in walletNames.enumerated() {
            let bottom = CGFloat(866 - marketIndex * 184)
            let card = NSBox(frame: NSRect(x: 12, y: bottom, width: 580, height: 174))
            card.boxType = .custom
            card.borderType = .lineBorder
            card.borderColor = NSColor.systemTeal.withAlphaComponent(0.24)
            card.fillColor = NSColor(calibratedRed: 0.04, green: 0.07, blue: 0.12, alpha: 0.72)
            card.title = ""
            walletDocument.addSubview(card)

            let enabled = NSButton(checkboxWithTitle: "\(market.1) wallet", target: self, action: #selector(walletSettingsChanged(_:)))
            enabled.frame = NSRect(x: 22, y: bottom + 148, width: 190, height: 22)
            enabled.contentTintColor = .white
            walletDocument.addSubview(enabled)
            addLabel("Wallet balance ₹", x: 370, y: bottom + 151, width: 100, size: 9)
            let allocation = NSTextField(string: "0")
            allocation.frame = NSRect(x: 475, y: bottom + 147, width: 100, height: 23)
            allocation.isEditable = false
            allocation.isSelectable = true
            walletDocument.addSubview(allocation)
            let cap = NSTextField(string: "One-lot requirement: waiting for prices")
            cap.frame = NSRect(x: 22, y: bottom + 126, width: 550, height: 18)
            cap.isEditable = false
            cap.isBordered = false
            cap.drawsBackground = false
            cap.font = .systemFont(ofSize: 9)
            cap.textColor = .secondaryLabelColor
            walletDocument.addSubview(cap)

            var strategies: [String: WalletStrategyControls] = [:]
            var optionViews: [NSView] = [cap]
            for (row, pair) in zip(strategyNames, strategyTitles).enumerated() {
                let y = bottom + CGFloat(101 - row * 25)
                let strategy = NSButton(checkboxWithTitle: pair.1, target: self, action: #selector(walletSettingsChanged(_:)))
                strategy.frame = NSRect(x: 22, y: y, width: 140, height: 21)
                strategy.contentTintColor = .white
                walletDocument.addSubview(strategy)
                let autoEntry = NSButton(checkboxWithTitle: "Auto entry", target: self, action: #selector(walletSettingsChanged(_:)))
                autoEntry.frame = NSRect(x: 170, y: y, width: 100, height: 21)
                autoEntry.contentTintColor = .systemTeal
                walletDocument.addSubview(autoEntry)
                strategies[pair.0] = WalletStrategyControls(enabled: strategy, autoEntry: autoEntry)
                optionViews.append(strategy)
                optionViews.append(autoEntry)
            }

            let discountLabel = addLabel("Discount", x: 22, y: bottom + 34, width: 80, size: 9, weight: .medium)
            let autoDiscount = NSTextField(string: "80")
            autoDiscount.frame = NSRect(x: 22, y: bottom + 9, width: 55, height: 23)
            autoDiscount.delegate = self
            walletDocument.addSubview(autoDiscount)
            let autoDiscountMode = walletModePicker(x: 80, y: bottom + 8)
            walletDocument.addSubview(autoDiscountMode)

            let takeProfitLabel = addLabel("Take profit", x: 210, y: bottom + 34, width: 90, size: 9, weight: .medium)
            let takeProfit = NSTextField(string: "0.3")
            takeProfit.frame = NSRect(x: 210, y: bottom + 9, width: 55, height: 23)
            takeProfit.delegate = self
            walletDocument.addSubview(takeProfit)
            let takeProfitMode = walletModePicker(x: 268, y: bottom + 8)
            walletDocument.addSubview(takeProfitMode)

            let stopLossLabel = addLabel("Stop loss", x: 400, y: bottom + 34, width: 82, size: 9, weight: .medium)
            let stopLoss = NSTextField(string: "0.6")
            stopLoss.frame = NSRect(x: 400, y: bottom + 9, width: 55, height: 23)
            stopLoss.delegate = self
            walletDocument.addSubview(stopLoss)
            let stopLossMode = walletModePicker(x: 458, y: bottom + 8)
            walletDocument.addSubview(stopLossMode)

            for picker in [autoDiscountMode, takeProfitMode, stopLossMode] {
                picker.target = self
                picker.action = #selector(walletSettingsChanged(_:))
            }
            optionViews.append(contentsOf: [discountLabel, autoDiscount, autoDiscountMode,
                                            takeProfitLabel, takeProfit, takeProfitMode,
                                            stopLossLabel, stopLoss, stopLossMode])
            walletMarketControls[market.0] = WalletMarketControls(
                enabled: enabled, strategies: strategies, optionViews: optionViews, cap: cap, allocation: allocation,
                requirements: cap, autoDiscount: autoDiscount, autoDiscountMode: autoDiscountMode,
                takeProfit: takeProfit, takeProfitMode: takeProfitMode,
                stopLoss: stopLoss, stopLossMode: stopLossMode
            )
        }

        let saveWalletButton = TradeXAnimatedButton(frame: NSRect(x: 22, y: 95, width: 170, height: 30))
        saveWalletButton.title = "Save wallet setup"
        saveWalletButton.target = self
        saveWalletButton.action = #selector(saveWalletSettingsClicked(_:))
        saveWalletButton.isBordered = false
        saveWalletButton.font = .systemFont(ofSize: 11, weight: .semibold)
        saveWalletButton.contentTintColor = .systemTeal
        saveWalletButton.layer?.backgroundColor = NSColor.systemTeal.withAlphaComponent(0.16).cgColor
        walletDocument.addSubview(saveWalletButton)
        walletStatusLabel = addLabel("Wallet settings are saved in TradeX.", x: 202, y: 101, width: 370, size: 10)
        walletStatusLabel.textColor = .secondaryLabelColor
        addLabel("Offsets use the nearest listed CE / PE strikes around ATM.", x: 22, y: 68, width: 560, size: 10).textColor = .secondaryLabelColor
        updateTransferSourceDisplay(resetAmount: true)
        walletScroll.contentView.scroll(to: NSPoint(x: 0, y: 900))
        walletScroll.reflectScrolledClipView(walletScroll.contentView)

        let dashboardButton = TradeXAnimatedButton(frame: NSRect(x: 24, y: 20, width: 210, height: 34))
        dashboardButton.title = "Open TradeX Dashboard"
        dashboardButton.target = self
        dashboardButton.action = #selector(openDashboardButton(_:))
        dashboardButton.isBordered = false
        dashboardButton.font = .systemFont(ofSize: 12, weight: .semibold)
        dashboardButton.contentTintColor = .systemTeal
        dashboardButton.layer?.backgroundColor = NSColor.systemTeal.withAlphaComponent(0.16).cgColor
        dashboardButton.frame = NSRect(x: 24, y: 20, width: 200, height: 32)
        window.contentView?.addSubview(dashboardButton)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func restoreControls() {
        alertSwitch.state = .on
        alertBelow.stringValue = "20"
        alertAbove.stringValue = "30"
        soundPicker.selectItem(at: 0)
        autoTradeCooldownPicker.selectItem(withTag: defaults.object(forKey: "autoTrade.cooldownSeconds") as? Int ?? 900)
        pairHistoryWindowPicker.selectItem(withTag: defaults.object(forKey: "pairHistory.windowSeconds") as? Int ?? 900)
        autoEntryConfirmationPicker.selectItem(withTag: defaults.object(forKey: "autoEntry.confirmationSeconds") as? Int ?? 3)
        minimumTradeHoldPicker.selectItem(withTag: defaults.object(forKey: "trade.minimumHoldSeconds") as? Int ?? 10)
        liveStrikesEachSidePicker.selectItem(withTag: defaults.object(forKey: "live.strikesEachSide") as? Int ?? 3)
        restoreTelegramSettings()
        restoreWalletSettings()
        if defaults.bool(forKey: "native.workloads.saved") {
            for (key, control) in sectionControls { control.state = defaults.bool(forKey: "section.\(key)") ? .on : .off }
            for (key, control) in marketControls { control.state = defaults.bool(forKey: "market.\(key)") ? .on : .off }
        } else {
            applyWorkloads(readDataJSON("workloads.json"))
        }
        synchronizeWalletMarketActivationFromMarkets(saveIfChanged: true)
        if defaults.bool(forKey: "native.alerts.saved") {
            alertSwitch.state = defaults.object(forKey: "alert.enabled") as? Bool == false ? .off : .on
            alertBelow.stringValue = String(defaults.object(forKey: "alert.below") as? Double ?? 20)
            alertAbove.stringValue = String(defaults.object(forKey: "alert.above") as? Double ?? 30)
            let sound = defaults.string(forKey: "alert.sound") ?? "chime"
            soundPicker.selectItem(at: ["chime", "pulse", "siren", "soft"].firstIndex(of: sound) ?? 0)
        } else {
            applyAlerts(readDataJSON("midpoint_alerts.json"))
        }
        setScrapingButton(on: false)
        statusLabel.stringValue = "Backend is OFF"
        updateCountdown()
    }

    private func setScrapingButton(on: Bool) {
        scrapingIsOn = on
        let stateColor = on ? NSColor.systemGreen : NSColor.systemRed
        scrapingSwitch?.title = "⏻"
        scrapingSwitch?.toolTip = on ? "Power off · stop backend" : "Power on · start backend"
        scrapingSwitch?.setAccessibilityLabel(on ? "Power off" : "Power on")
        scrapingSwitch?.layer?.cornerRadius = 30
        scrapingSwitch?.layer?.borderWidth = 1.5
        scrapingSwitch?.layer?.borderColor = stateColor.withAlphaComponent(0.85).cgColor
        scrapingSwitch?.contentTintColor = stateColor
        scrapingSwitch?.layer?.backgroundColor = stateColor.withAlphaComponent(0.18).cgColor
        scrapingSwitch?.layer?.shadowColor = stateColor.cgColor
        scrapingSwitch?.layer?.shadowRadius = on ? 11 : 0
        scrapingSwitch?.layer?.shadowOpacity = on ? 0.75 : 0
    }

    private func readDataJSON(_ name: String) -> [String: Any]? {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/TradeX/data", isDirectory: true)
            .appendingPathComponent(name)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    private func telegramSettingsURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/TradeX/data", isDirectory: true)
            .appendingPathComponent("telegram_settings.json")
    }

    private func walletSettingsURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/TradeX/data", isDirectory: true)
            .appendingPathComponent("wallet_settings.json")
    }

    private func restoreWalletSettings() {
        let saved = readDataJSON("wallet_settings.json") ?? [:]
        walletTotalBalance = saved["main_balance"] as? Double ?? 100000
        walletReservedCapital = saved["wallet_reserved_total"] as? Double ?? 0
        let markets = saved["markets"] as? [String: [String: Any]] ?? [:]
        for (name, controls) in walletMarketControls {
            let market = markets[name] ?? [:]
            controls.enabled.state = (market["enabled"] as? Bool ?? false) ? .on : .off
            controls.cap.stringValue = "0"
            controls.allocation.stringValue = String(market["wallet_balance"] as? Double ?? market["budget_cap"] as? Double ?? 0)
            let legacyStrategy = String(market["strategy"] as? String ?? "alpha").lowercased()
            let enabledStrategies = Set(market["strategies_enabled"] as? [String] ?? [legacyStrategy])
            let autoEntryStrategies = Set(market["auto_entry_strategies"] as? [String]
                ?? ((market["auto_entry_enabled"] as? Bool ?? false) ? [legacyStrategy] : []))
            for (strategy, toggles) in controls.strategies {
                toggles.enabled.state = enabledStrategies.contains(strategy) ? .on : .off
                toggles.autoEntry.state = autoEntryStrategies.contains(strategy) ? .on : .off
                toggles.autoEntry.isEnabled = controls.enabled.state == .on && toggles.enabled.state == .on
            }
            controls.autoDiscount.stringValue = String(market["auto_discount"] as? Double ?? 80)
            controls.autoDiscountMode.selectItem(at: (market["auto_discount_mode"] as? String ?? "percent") == "amount" ? 0 : 1)
            controls.takeProfit.stringValue = String(market["take_profit"] as? Double ?? 0.3)
            controls.takeProfitMode.selectItem(at: (market["take_profit_mode"] as? String ?? "percent") == "amount" ? 0 : 1)
            controls.stopLoss.stringValue = String(market["stop_loss"] as? Double ?? 0.6)
            controls.stopLossMode.selectItem(at: (market["stop_loss_mode"] as? String ?? "percent") == "amount" ? 0 : 1)
        }
        updateWalletMainBalanceDisplay()
        walletStatusLabel.stringValue = "Wallet settings are saved in TradeX."
    }

    private func allocatedWalletBalance() -> Double {
        walletMarketControls.values.reduce(0.0) { $0 + (Double($1.allocation.stringValue) ?? 0) }
    }

    private func updateWalletMainBalanceDisplay() {
        walletMainBalanceField.stringValue = String(max(0, walletTotalBalance - allocatedWalletBalance() - walletReservedCapital))
        if walletTransferSlider != nil { updateTransferSourceDisplay(resetAmount: false) }
    }

    private func walletTransferSourceBalance() -> Double {
        guard let source = walletTransferSource.selectedItem?.representedObject as? String else { return 0 }
        if source == "MAIN" { return max(0, walletTotalBalance - allocatedWalletBalance() - walletReservedCapital) }
        return max(0, Double(walletMarketControls[source]?.allocation.stringValue ?? "0") ?? 0)
    }

    private func formattedWalletAmount(_ amount: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_IN")
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = 2
        formatter.minimumFractionDigits = 0
        return formatter.string(from: NSNumber(value: max(0, amount))) ?? String(amount)
    }

    private func updateTransferSourceDisplay(resetAmount: Bool) {
        guard walletTransferSlider != nil, walletTransferSourceBalanceLabel != nil else { return }
        let source = walletTransferSource.selectedItem?.representedObject as? String ?? "MAIN"
        let target = walletTransferTarget.selectedItem?.representedObject as? String ?? ""
        let sourceTitle = walletTransferSource.selectedItem?.title ?? "Main"
        let balance = walletTransferSourceBalance()
        if source == target {
            walletTransferSourceBalanceLabel.stringValue = "Choose a different destination · \(sourceTitle) balance: ₹\(formattedWalletAmount(balance))"
            walletTransferSlider.isEnabled = false
        } else {
            walletTransferSourceBalanceLabel.stringValue = "Available in \(sourceTitle): ₹\(formattedWalletAmount(balance)) · drag the bar to set the amount"
            walletTransferSlider.isEnabled = balance > 0
        }
        walletTransferSlider.minValue = 0
        walletTransferSlider.maxValue = balance
        if resetAmount {
            walletTransferAmount.stringValue = "0"
            walletTransferSlider.doubleValue = 0
        } else {
            let amount = max(0, Double(walletTransferAmount.stringValue) ?? 0)
            walletTransferSlider.doubleValue = min(balance, amount)
        }
    }

    @objc private func transferWalletSelectionChanged(_ sender: NSPopUpButton) {
        updateTransferSourceDisplay(resetAmount: sender === walletTransferSource)
    }

    @objc private func transferWalletSliderChanged(_ sender: NSSlider) {
        walletTransferAmount.stringValue = String(format: "%.2f", sender.doubleValue)
    }

    private func walletSettingsPayload() -> [String: Any]? {
        let mainBalance = walletTotalBalance
        guard mainBalance.isFinite, mainBalance >= 0 else {
            walletStatusLabel.stringValue = "Enter a valid non-negative main balance."
            return nil
        }
        var markets: [String: [String: Any]] = [:]
        var totalAllocated = 0.0
        for (name, controls) in walletMarketControls {
            // `cap` is a display-only label. Live refreshes replace it with
            // strategy requirement text, so it must never be parsed as an
            // editable numeric field when saving wallet balances.
            guard let allocation = Double(controls.allocation.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)), allocation.isFinite, allocation >= 0,
                  let autoDiscount = Double(controls.autoDiscount.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)), autoDiscount.isFinite, autoDiscount >= 0,
                  let takeProfit = Double(controls.takeProfit.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)), takeProfit.isFinite, takeProfit >= 0,
                  let stopLoss = Double(controls.stopLoss.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)), stopLoss.isFinite, stopLoss >= 0 else {
                setWalletSettingsStatus("Enter non-negative numbers for each market balance, discount, take profit, and stop loss.")
                return nil
            }
            totalAllocated += allocation
            let enabledStrategies = controls.strategies.filter { $0.value.enabled.state == .on }.map(\.key).sorted()
            let autoEntryStrategies = controls.strategies.filter {
                $0.value.enabled.state == .on && $0.value.autoEntry.state == .on
            }.map(\.key).sorted()
            if controls.enabled.state == .on && !autoEntryStrategies.isEmpty && autoDiscount <= 0 {
                setWalletSettingsStatus("Auto discount must be greater than zero for enabled markets.")
                return nil
            }
            let strategy = enabledStrategies.first ?? "alpha"
            markets[name] = [
                "enabled": controls.enabled.state == .on,
                "auto_entry_enabled": !autoEntryStrategies.isEmpty,
                "strategies_enabled": enabledStrategies,
                "auto_entry_strategies": autoEntryStrategies,
                "budget_cap": allocation,
                "wallet_balance": allocation,
                "strategy": strategy,
                "auto_discount": autoDiscount,
                "auto_discount_mode": controls.autoDiscountMode.indexOfSelectedItem == 0 ? "amount" : "percent",
                "take_profit": takeProfit,
                "take_profit_mode": controls.takeProfitMode.indexOfSelectedItem == 0 ? "amount" : "percent",
                "stop_loss": stopLoss,
                "stop_loss_mode": controls.stopLossMode.indexOfSelectedItem == 0 ? "amount" : "percent"
            ]
        }
        guard totalAllocated + walletReservedCapital <= mainBalance + 0.005 else {
            setWalletSettingsStatus("Market-wallet balances plus open-trade capital exceed the total paper balance. Transfer funds back or increase the total balance.")
            return nil
        }
        return ["main_balance": mainBalance, "markets": markets,
                "wallet_reserved_total": walletReservedCapital]
    }

    @objc private func walletSettingsChanged(_ sender: Any?) {
        if let button = sender as? NSButton,
           let market = walletMarketControls.first(where: { $0.value.enabled === button })?.key {
            marketControls[market]?.state = button.state
            synchronizeWalletMarketActivationFromMarkets(saveIfChanged: false)
            defaults.set(true, forKey: "native.workloads.saved")
            saveNativeSettings()
            saveWalletSettings()
            if backend?.isRunning == true {
                postJSON(path: "/api/workloads", body: workloadPayload(), retries: 2) { _, _, _ in }
            }
            return
        }
        for controls in walletMarketControls.values {
            for toggles in controls.strategies.values {
                if toggles.enabled.state != .on { toggles.autoEntry.state = .off }
                toggles.autoEntry.isEnabled = controls.enabled.state == .on && toggles.enabled.state == .on
            }
        }
        saveWalletSettings()
    }

    @objc private func editMainBalanceClicked(_ sender: NSButton) {
        let chooser = NSAlert()
        chooser.messageText = "Adjust paper balance"
        chooser.informativeText = "Choose whether to add money to or remove money from the total paper balance."
        chooser.addButton(withTitle: "+ Add more money")
        chooser.addButton(withTitle: "− Remove money")
        chooser.addButton(withTitle: "Cancel")
        let choice = chooser.runModal()
        guard choice == .alertFirstButtonReturn || choice == .alertSecondButtonReturn else { return }
        let addingMoney = choice == .alertFirstButtonReturn

        let input = NSTextField(string: "")
        input.frame = NSRect(x: 0, y: 0, width: 260, height: 26)
        input.placeholderString = "Amount in ₹"
        let amountAlert = NSAlert()
        amountAlert.messageText = addingMoney ? "Add money" : "Remove money"
        amountAlert.informativeText = "Current total balance: ₹\(formattedWalletAmount(walletTotalBalance))\nEnter the amount to \(addingMoney ? "add" : "remove")."
        amountAlert.accessoryView = input
        amountAlert.addButton(withTitle: "Continue")
        amountAlert.addButton(withTitle: "Cancel")
        guard amountAlert.runModal() == .alertFirstButtonReturn else { return }

        guard let amount = Double(input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)),
              amount.isFinite, amount > 0 else {
            showBalanceAdjustmentError("Enter a valid amount greater than ₹0.")
            return
        }
        let committedCapital = allocatedWalletBalance() + walletReservedCapital
        let mainAvailable = max(0, walletTotalBalance - committedCapital)
        let newBalance = addingMoney ? walletTotalBalance + amount : walletTotalBalance - amount
        guard newBalance.isFinite, newBalance <= 1_000_000_000_000_000 else {
            showBalanceAdjustmentError("The updated total balance exceeds the supported limit.")
            return
        }
        guard addingMoney || amount <= mainAvailable + 0.005 else {
            showBalanceAdjustmentError("You can remove up to ₹\(formattedWalletAmount(mainAvailable)) from Main. Market wallets and open trades already use the rest.")
            return
        }

        let newMainAvailable = max(0, newBalance - committedCapital)
        let review = NSAlert()
        review.messageText = "Confirm balance change"
        review.informativeText = "\(addingMoney ? "Add" : "Remove") ₹\(formattedWalletAmount(amount))\nYour total balance will be ₹\(formattedWalletAmount(newBalance)).\nMain available after the change: ₹\(formattedWalletAmount(newMainAvailable))."
        review.addButton(withTitle: "OK")
        review.addButton(withTitle: "Cancel")
        guard review.runModal() == .alertFirstButtonReturn else { return }

        walletTotalBalance = newBalance
        updateWalletMainBalanceDisplay()
        saveWalletSettings()
    }

    private func showBalanceAdjustmentError(_ message: String) {
        walletStatusLabel.stringValue = message
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Balance not changed"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    @objc private func transferWalletFunds(_ sender: NSButton) {
        guard let amount = Double(walletTransferAmount.stringValue), amount.isFinite, amount > 0,
              let source = walletTransferSource.selectedItem?.representedObject as? String,
              let target = walletTransferTarget.selectedItem?.representedObject as? String,
              walletTotalBalance.isFinite, walletTotalBalance >= 0 else {
            setWalletTransferStatus("Choose source and destination wallets and enter a positive amount.", isError: true)
            return
        }
        guard !walletTransferInFlight else { return }
        let totalAllocated = allocatedWalletBalance()
        let main = walletTotalBalance
        guard source != target else {
            setWalletTransferStatus("Choose two different wallets.", isError: true)
            return
        }
        let sourceBalance: Double
        if source == "MAIN" {
            sourceBalance = max(0, main - totalAllocated - walletReservedCapital)
        } else if let controls = walletMarketControls[source] {
            sourceBalance = Double(controls.allocation.stringValue) ?? 0
        } else {
            setWalletTransferStatus("The source wallet is unavailable.", isError: true)
            return
        }
        // The running backend has the latest wallet and open-trade reservations.
        // Validate against it instead of rejecting a valid transfer from a
        // briefly stale native-app snapshot.
        if backend?.isRunning != true, amount > sourceBalance + 0.005 {
            setWalletTransferStatus(source == "MAIN"
                ? "Transfer exceeds unallocated funds in the main wallet."
                : "Transfer exceeds the source market wallet balance.", isError: true)
            return
        }

        if backend?.isRunning == true {
            walletTransferInFlight = true
            sender.isEnabled = false
            setWalletTransferStatus("Transferring funds and syncing the dashboard…")
            postJSON(path: "/api/wallet-transfer", body: [
                "source": source,
                "target": target,
                "amount": amount
            ], retries: 0) { [weak self] data, response, error in
                let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                let result = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    self.walletTransferInFlight = false
                    sender.isEnabled = true
                    guard error == nil, statusCode == 200, result?["ok"] as? Bool == true,
                          let settings = result?["settings"] as? [String: Any] else {
                        let detail = result?["error"] as? String
                        self.setWalletTransferStatus(detail ?? (error.map { "Transfer failed: \($0.localizedDescription)" }
                            ?? "Transfer failed (HTTP \(statusCode)). Wallet balances were not changed."), isError: true)
                        return
                    }
                    self.applyTransferredWalletSettings(settings)
                    self.walletTransferAmount.stringValue = "0"
                    self.updateTransferSourceDisplay(resetAmount: true)
                    self.setWalletTransferStatus("Transferred ₹\(self.formattedWalletAmount(amount)) from \(self.walletTransferSource.selectedItem?.title ?? source) to \(self.walletTransferTarget.selectedItem?.title ?? target). App and website synced.")
                }
            }
            return
        }

        // The installed app can be used with scraping stopped. In that case,
        // save the same transfer to the shared settings file; the website and
        // backend will load it the next time the local service starts.
        if source != "MAIN", let controls = walletMarketControls[source] {
            controls.allocation.stringValue = String(max(0, sourceBalance - amount))
        }
        if target != "MAIN", let controls = walletMarketControls[target] {
            let targetBalance = Double(controls.allocation.stringValue) ?? 0
            controls.allocation.stringValue = String(targetBalance + amount)
        }
        walletTransferAmount.stringValue = "0"
        updateWalletMainBalanceDisplay()
        saveWalletSettings()
        if walletStatusLabel.stringValue.hasPrefix("Saved in TradeX.") {
            setWalletTransferStatus("Transfer saved locally. The website will sync when the backend starts.")
        } else {
            setWalletTransferStatus("Transfer saved in the local wallet.")
        }
    }

    private func setWalletTransferStatus(_ message: String, isError: Bool = false) {
        walletTransferStatusLabel.stringValue = message
        walletTransferStatusLabel.textColor = isError ? .systemRed : .systemGreen
        walletStatusLabel.stringValue = message
    }

    private func applyTransferredWalletSettings(_ settings: [String: Any]) {
        if let mainBalance = settings["main_balance"] as? Double {
            walletTotalBalance = mainBalance
        }
        walletReservedCapital = settings["wallet_reserved_total"] as? Double ?? 0
        let markets = settings["markets"] as? [String: [String: Any]] ?? [:]
        for (name, controls) in walletMarketControls {
            let market = markets[name] ?? [:]
            if let balance = market["wallet_balance"] as? Double {
                controls.allocation.stringValue = String(balance)
            }
        }
        if let mainAvailable = settings["main_available_balance"] as? Double {
            walletMainBalanceField.stringValue = String(max(0, mainAvailable))
        } else {
            updateWalletMainBalanceDisplay()
        }
        updateTransferSourceDisplay(resetAmount: false)
    }

    @objc private func saveWalletSettingsClicked(_ sender: NSButton) {
        saveWalletSettings()
    }

    private func saveWalletSettings() {
        guard let payload = walletSettingsPayload() else { return }
        do {
            let directory = walletSettingsURL().deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: walletSettingsURL(), options: .atomic)
            let markets = payload["markets"] as? [String: [String: Any]] ?? [:]
            let enabledMarkets = markets.filter { $0.value["enabled"] as? Bool == true }.map(\.key)
            if !enabledMarkets.isEmpty {
                sectionControls["terminal"]?.state = .on
                for name in enabledMarkets { marketControls[name]?.state = .on }
                defaults.set(true, forKey: "native.workloads.saved")
                saveNativeSettings()
            }
            let workloadData = try JSONSerialization.data(withJSONObject: workloadPayload(), options: [.prettyPrinted, .sortedKeys])
            try workloadData.write(to: directory.appendingPathComponent("workloads.json"), options: .atomic)
            setWalletSettingsStatus(backend?.isRunning == true
                ? "Saving wallet settings to the local service…"
                : "Saved in TradeX. Start live scanning to run enabled strategies.")
            guard backend?.isRunning == true else { return }
            postJSON(path: "/api/wallet-settings", body: payload, retries: 2) { [weak self] data, response, error in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if error == nil && statusCode == 200 {
                        if let result = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any],
                           let workloads = result["workloads"] as? [String: Any] {
                            self.applyWorkloads(workloads)
                            self.defaults.set(true, forKey: "native.workloads.saved")
                        }
                        self.setWalletSettingsStatus("Wallet settings saved and synced to the dashboard.")
                    } else {
                        let body = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
                        self.setWalletSettingsStatus(body?["error"] as? String ?? "Saved locally; dashboard sync failed.")
                    }
                }
            }
        } catch {
            setWalletSettingsStatus("Could not save wallet settings: \(error.localizedDescription)")
        }
    }

    private func setWalletSettingsStatus(_ message: String) {
        walletStatusLabel.stringValue = message
        if walletBalanceStatusLabel != nil {
            walletBalanceStatusLabel.stringValue = message
            walletBalanceStatusLabel.textColor = .secondaryLabelColor
        }
    }

    private func restoreTelegramSettings() {
        let saved = readDataJSON("telegram_settings.json") ?? [:]
        telegramEnabledControl.state = (saved["enabled"] as? Bool ?? false) ? .on : .off
        telegramLiveScanUpdatesControl.state = (saved["live_scan_updates_enabled"] as? Bool ?? false) ? .on : .off
        let interval = saved["live_scan_interval_seconds"] as? Int ?? ((saved["live_scan_interval_minutes"] as? Int ?? 15) * 60)
        telegramLiveScanIntervalPicker.selectItem(withTag: interval)
        telegramBotIdentityField.stringValue = saved["bot_user_id"] as? String ?? ""
        telegramChatIDField.stringValue = saved["chat_id"] as? String ?? ""
        telegramLiveScanChatIDField.stringValue = saved["live_scan_chat_id"] as? String ?? saved["chat_id"] as? String ?? ""
        telegramTokenField.stringValue = ""
        telegramClearTokenControl.state = .off
        let tokenExists = !(saved["bot_token"] as? String ?? "").isEmpty
        telegramTokenField.placeholderString = tokenExists
            ? "Saved token is hidden; leave blank to keep it"
            : "Paste a rotated BotFather token"
        telegramStatusLabel.stringValue = tokenExists
            ? "A bot token is saved locally. The token is hidden."
            : "No bot token is saved yet."
    }

    @discardableResult
    private func saveTelegramSettings() -> Bool {
        let saved = readDataJSON("telegram_settings.json") ?? [:]
        let typedToken = telegramTokenField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let clearToken = telegramClearTokenControl.state == .on
        let token = clearToken ? "" : (typedToken.isEmpty ? (saved["bot_token"] as? String ?? "") : typedToken)
        let botIdentity = telegramBotIdentityField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let chatID = telegramChatIDField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveScanChatID = telegramLiveScanChatIDField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveScanUpdatesEnabled = telegramLiveScanUpdatesControl.state == .on
        let enabled = telegramEnabledControl.state == .on
        let liveScanIntervalSeconds = telegramLiveScanIntervalPicker.selectedTag()
        let liveScanIntervalMinutes = max(1, (liveScanIntervalSeconds + 59) / 60)
        let hasChatIDs: (String) -> Bool = { !$0.split(separator: ",").allSatisfy { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }
        if ((enabled && (token.isEmpty || botIdentity.isEmpty || !hasChatIDs(chatID)))
            || (liveScanUpdatesEnabled && (token.isEmpty || botIdentity.isEmpty || !hasChatIDs(liveScanChatID)))) {
            telegramStatusLabel.stringValue = "Enter the bot token and username, plus a chat ID for each enabled notification type."
            return false
        }

        let values: [String: Any] = [
            "enabled": enabled,
            "bot_token": token,
            "bot_user_id": botIdentity,
            "chat_id": chatID,
            "live_scan_chat_id": liveScanChatID,
            "live_scan_updates_enabled": liveScanUpdatesEnabled,
            "live_scan_interval_seconds": liveScanIntervalSeconds,
            "live_scan_interval_minutes": liveScanIntervalMinutes
        ]
        do {
            let directory = telegramSettingsURL().deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: values, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: telegramSettingsURL(), options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: telegramSettingsURL().path)
            telegramTokenField.stringValue = ""
            telegramClearTokenControl.state = .off
            telegramTokenField.placeholderString = token.isEmpty
                ? "Paste a rotated BotFather token"
                : "Saved token is hidden; leave blank to keep it"
            telegramStatusLabel.stringValue = "Telegram settings saved locally. The token is hidden."

            if backend?.isRunning == true {
                postJSON(path: "/api/telegram-settings", body: [
                    "enabled": enabled,
                    "bot_token": typedToken,
                    "bot_user_id": botIdentity,
                    "chat_id": chatID,
                    "live_scan_chat_id": liveScanChatID,
                    "clear_token": clearToken,
                    "live_scan_updates_enabled": liveScanUpdatesEnabled,
                    "live_scan_interval_seconds": liveScanIntervalSeconds,
                    "live_scan_interval_minutes": liveScanIntervalMinutes
                ], retries: 0) { [weak self] _, response, error in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        if error != nil || (response as? HTTPURLResponse)?.statusCode != 200 {
                            self.telegramStatusLabel.stringValue = "Saved locally; restart the backend to apply these settings."
                        }
                    }
                }
            }
            return true
        } catch {
            telegramStatusLabel.stringValue = "Could not save Telegram settings locally."
            return false
        }
    }

    @objc private func saveTelegramSettingsClicked(_ sender: NSButton) {
        saveTelegramSettings()
    }

    private func sendTelegramTest(path: String, destinationKey: String, status: String, success: String) {
        guard saveTelegramSettings() else { return }
        let saved = readDataJSON("telegram_settings.json") ?? [:]
        let token = saved["bot_token"] as? String ?? ""
        let botIdentity = saved["bot_user_id"] as? String ?? ""
        let chatID = saved[destinationKey] as? String ?? ""
        guard !token.isEmpty, !botIdentity.isEmpty,
              !chatID.split(separator: ",").allSatisfy({ $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
            telegramStatusLabel.stringValue = "Enter the bot token, bot username, and matching chat ID first."
            return
        }
        if backend?.isRunning != true {
            do { try startBackend() }
            catch {
                telegramStatusLabel.stringValue = "Could not start the local service for this test."
                return
            }
        }
        telegramStatusLabel.stringValue = status
        let settingsPayload: [String: Any] = [
            "enabled": saved["enabled"] as? Bool ?? false,
            "bot_token": token,
            "bot_user_id": botIdentity,
            "chat_id": saved["chat_id"] as? String ?? "",
            "live_scan_chat_id": saved["live_scan_chat_id"] as? String ?? "",
            "clear_token": false,
            "live_scan_updates_enabled": saved["live_scan_updates_enabled"] as? Bool ?? false,
            "live_scan_interval_seconds": saved["live_scan_interval_seconds"] as? Int ?? ((saved["live_scan_interval_minutes"] as? Int ?? 15) * 60),
            "live_scan_interval_minutes": saved["live_scan_interval_minutes"] as? Int ?? 15
        ]
        postJSON(path: "/api/telegram-settings", body: settingsPayload, retries: 20) { [weak self] _, settingsResponse, settingsError in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard settingsError == nil, (settingsResponse as? HTTPURLResponse)?.statusCode == 200 else {
                    self.telegramStatusLabel.stringValue = "Could not load Telegram settings into the local service."
                    return
                }
                self.postJSON(path: path, body: [:], retries: 0) { data, response, error in
                    DispatchQueue.main.async {
                        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                        if error == nil && statusCode == 200 {
                            self.telegramStatusLabel.stringValue = success
                        } else {
                            let responseJSON = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
                            self.telegramStatusLabel.stringValue = responseJSON?["error"] as? String ?? "Telegram test failed. Check the bot settings and chat ID."
                        }
                    }
                }
            }
        }
    }

    @objc private func sendTelegramTestCardClicked(_ sender: NSButton) {
        sendTelegramTest(path: "/api/telegram/test", destinationKey: "chat_id", status: "Sending test trade card…", success: "Test trade card sent.")
    }

    @objc private func sendTelegramLiveUpdateTestClicked(_ sender: NSButton) {
        sendTelegramTest(path: "/api/telegram/test-live-update", destinationKey: "live_scan_chat_id", status: "Sending test live update…", success: "Test live update sent.")
    }

    private func startBackend() throws {
        if let backend = backend, backend.isRunning { return }
        guard let resources = Bundle.main.resourceURL else { throw NSError(domain: "TradeX", code: 1, userInfo: [NSLocalizedDescriptionKey: "App resources are missing."]) }
        let backendDir = resources.appendingPathComponent("backend", isDirectory: true)
        let python = resources.appendingPathComponent("runtime/bin/python")
        let dataDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/TradeX/data", isDirectory: true)
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        let seed = backendDir.appendingPathComponent("tradex_config.json")
        let config = dataDir.appendingPathComponent("tradex_config.json")
        if !FileManager.default.fileExists(atPath: config.path) { try FileManager.default.copyItem(at: seed, to: config) }

        let process = Process()
        process.executableURL = python
        process.arguments = [backendDir.appendingPathComponent("app.py").path]
        process.currentDirectoryURL = backendDir
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = String(port)
        env["TRADEX_DATA_DIR"] = dataDir.path
        env["PLAYWRIGHT_BROWSERS_PATH"] = resources.appendingPathComponent("ms-playwright").path
        env["PYTHONUNBUFFERED"] = "1"
        process.environment = env

        let backendLog = dataDir.appendingPathComponent("backend.log")
        if !FileManager.default.fileExists(atPath: backendLog.path) { FileManager.default.createFile(atPath: backendLog.path, contents: nil) }
        let logHandle = try FileHandle(forWritingTo: backendLog)
        try logHandle.seekToEnd()
        process.standardOutput = logHandle
        process.standardError = logHandle
        process.terminationHandler = { [weak self] terminated in
            try? "\nBackend exited with status \(terminated.terminationStatus)\n".write(to: backendLog, atomically: true, encoding: .utf8)
            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.backend === terminated { self.backend = nil }
                if self.scrapingIsOn {
                    self.setScrapingButton(on: false)
                    self.statusLabel?.stringValue = "Backend stopped"
                    self.updateCountdown()
                }
            }
        }
        try process.run()
        backend = process
    }

    @objc private func toggleScraping(_ sender: NSButton) {
        sender.isEnabled = false
        let enabled = !scrapingIsOn
        if enabled {
            statusLabel.stringValue = "Starting backend…"
            do {
                try startBackend()
                postJSON(path: "/api/scraping", body: ["enabled": true], retries: 40) { [weak self] data, response, error in
                    guard let self = self else { return }
                    let result = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
                    let actualEnabled = result?["enabled"] as? Bool ?? false
                    let ok = error == nil && (response as? HTTPURLResponse)?.statusCode == 200 && actualEnabled
                    DispatchQueue.main.async {
                        sender.isEnabled = true
                        guard ok else {
                            self.setScrapingButton(on: false)
                            self.backend?.terminate()
                            self.statusLabel.stringValue = "Could not start the backend"
                            self.updateCountdown()
                            return
                        }
                        self.setScrapingButton(on: true)
                        self.statusLabel.stringValue = "Scraping is ON · opening dashboard…"
                        self.synchronizeSettingsAndOpenDashboard()
                    }
                }
            } catch {
                sender.isEnabled = true
                self.setScrapingButton(on: false)
                statusLabel.stringValue = "Could not start the backend"
                showError(error.localizedDescription)
            }
        } else {
            statusLabel.stringValue = "Stopping backend…"
            stopAlertSound()
            postJSON(path: "/api/shutdown", body: [:], retries: 0) { [weak self] _, _, _ in
                guard let self = self else { return }
                DispatchQueue.main.async {
                    self.waitForBackendExit(attempt: 0) {
                        sender.isEnabled = true
                        self.setScrapingButton(on: false)
                        self.statusLabel.stringValue = self.backend?.isRunning == true ? "Backend did not stop · force stopping…" : "Scraping is OFF · backend stopped"
                        self.updateCountdown()
                    }
                }
            }
        }
    }

    private func synchronizeSettingsAndOpenDashboard() {
        let syncTradeSettings: () -> Void = { [weak self] in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.postJSON(path: "/api/trading-settings", body: self.tradingSettingsPayload(), retries: 20) { _, _, _ in
                    DispatchQueue.main.async { self.openDashboardInChrome() }
                }
            }
        }
        let syncAlerts: () -> Void = { [weak self] in
            guard let self = self else { return }
            if self.defaults.bool(forKey: "native.alerts.saved") {
                self.postJSON(path: "/api/midpoint-alerts", body: self.alertPayload(), retries: 20) { _, _, _ in
                    syncTradeSettings()
                }
            } else {
                self.getJSON(path: "/api/midpoint-alerts") { alerts in
                    DispatchQueue.main.async {
                        self.applyAlerts(alerts)
                        syncTradeSettings()
                    }
                }
            }
        }
        if defaults.bool(forKey: "native.workloads.saved") {
            postJSON(path: "/api/workloads", body: workloadPayload(), retries: 20) { _, _, _ in syncAlerts() }
        } else {
            getJSON(path: "/api/workloads") { [weak self] workloads in
                guard let self = self else { return }
                DispatchQueue.main.async {
                    self.applyWorkloads(workloads)
                    syncAlerts()
                }
            }
        }
    }

    private func workloadPayload() -> [String: Any] {
        var sections: [String: Bool] = [:]
        var instruments: [String: Bool] = [:]
        for (key, control) in sectionControls { sections[key] = control.state == .on }
        for (key, control) in marketControls { instruments[key] = control.state == .on }
        return ["sections": sections, "instruments": instruments]
    }

    private func alertPayload() -> [String: Any] {
        let sounds = ["chime", "pulse", "siren", "soft"]
        return ["enabled": alertSwitch.state == .on,
                "below": max(0, Double(alertBelow.stringValue) ?? 20),
                "above": max(0, Double(alertAbove.stringValue) ?? 30),
                "sound": sounds[min(max(soundPicker.indexOfSelectedItem, 0), sounds.count - 1)]]
    }

    private func tradingSettingsPayload() -> [String: Any] {
        return ["auto_trade_cooldown_seconds": autoTradeCooldownPicker.selectedTag(),
                "pair_history_window_seconds": pairHistoryWindowPicker.selectedTag(),
                "auto_entry_confirmation_seconds": autoEntryConfirmationPicker.selectedTag(),
                "minimum_trade_hold_seconds": minimumTradeHoldPicker.selectedTag(),
                "live_strikes_each_side": liveStrikesEachSidePicker.selectedTag()]
    }

    private func saveNativeSettings() {
        for (key, control) in sectionControls { defaults.set(control.state == .on, forKey: "section.\(key)") }
        for (key, control) in marketControls { defaults.set(control.state == .on, forKey: "market.\(key)") }
        defaults.set(alertSwitch.state == .on, forKey: "alert.enabled")
        defaults.set(max(0, Double(alertBelow.stringValue) ?? 20), forKey: "alert.below")
        defaults.set(max(0, Double(alertAbove.stringValue) ?? 30), forKey: "alert.above")
        let sounds = ["chime", "pulse", "siren", "soft"]
        defaults.set(sounds[min(max(soundPicker.indexOfSelectedItem, 0), sounds.count - 1)], forKey: "alert.sound")
        defaults.set(autoTradeCooldownPicker.selectedTag(), forKey: "autoTrade.cooldownSeconds")
        defaults.set(pairHistoryWindowPicker.selectedTag(), forKey: "pairHistory.windowSeconds")
        defaults.set(autoEntryConfirmationPicker.selectedTag(), forKey: "autoEntry.confirmationSeconds")
        defaults.set(minimumTradeHoldPicker.selectedTag(), forKey: "trade.minimumHoldSeconds")
        defaults.set(liveStrikesEachSidePicker.selectedTag(), forKey: "live.strikesEachSide")
    }

    @objc private func settingChanged(_ sender: NSButton) {
        if marketControls.values.contains(where: { $0 === sender }) {
            synchronizeWalletMarketActivationFromMarkets(saveIfChanged: false)
            saveWalletSettings()
        }
        defaults.set(true, forKey: "native.workloads.saved")
        saveNativeSettings()
        guard backend?.isRunning == true else { return }
        postJSON(path: "/api/workloads", body: workloadPayload(), retries: 2) { _, _, _ in }
    }

    @objc private func alertSettingsChanged(_ sender: Any?) {
        defaults.set(true, forKey: "native.alerts.saved")
        saveNativeSettings()
        if alertSwitch.state == .off { stopAlertSound() }
        guard backend?.isRunning == true else { return }
        postJSON(path: "/api/midpoint-alerts", body: alertPayload(), retries: 2) { _, _, _ in }
    }

    @objc private func tradingSettingsChanged(_ sender: Any?) {
        saveNativeSettings()
        guard backend?.isRunning == true else { return }
        postJSON(path: "/api/trading-settings", body: tradingSettingsPayload(), retries: 2) { _, _, _ in }
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        guard let field = obj.object as? NSTextField else { return }
        if field === alertBelow || field === alertAbove {
            alertSettingsChanged(nil)
            return
        }
        let isWalletField = walletMarketControls.values.contains { controls in
            field === controls.autoDiscount || field === controls.takeProfit || field === controls.stopLoss
        }
        if isWalletField { saveWalletSettings() }
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField, field === walletTransferAmount else { return }
        updateTransferSourceDisplay(resetAmount: false)
    }

    private func applyWorkloads(_ value: [String: Any]?) {
        guard let value = value else { return }
        let sections = value["sections"] as? [String: Bool] ?? [:]
        let instruments = value["instruments"] as? [String: Bool] ?? [:]
        for (key, control) in sectionControls { control.state = (sections[key] ?? false) ? .on : .off }
        for (key, control) in marketControls { control.state = (instruments[key] ?? false) ? .on : .off }
        synchronizeWalletMarketActivationFromMarkets(saveIfChanged: true)
        saveNativeSettings()
    }

    private func synchronizeWalletMarketActivationFromMarkets(saveIfChanged: Bool) {
        var changed = false
        for (name, controls) in walletMarketControls {
            let active = marketControls[name]?.state == .on
            let nextState: NSControl.StateValue = active ? .on : .off
            if controls.enabled.state != nextState { changed = true }
            controls.enabled.state = nextState
            controls.enabled.toolTip = active ? "Market active · strategy options are available" : "Market inactive · wallet balance is preserved"
            for view in controls.optionViews { view.isHidden = !active }
            for toggles in controls.strategies.values {
                toggles.autoEntry.isEnabled = active && toggles.enabled.state == .on
            }
        }
        if changed && saveIfChanged { saveWalletSettings() }
    }

    private func applyAlerts(_ value: [String: Any]?) {
        guard let value = value else { return }
        alertSwitch.state = (value["enabled"] as? Bool ?? true) ? .on : .off
        alertBelow.stringValue = String(value["below"] as? Double ?? 20)
        alertAbove.stringValue = String(value["above"] as? Double ?? 30)
        let sound = value["sound"] as? String ?? "chime"
        soundPicker.selectItem(at: ["chime", "pulse", "siren", "soft"].firstIndex(of: sound) ?? 0)
        saveNativeSettings()
    }

    private func postJSON(path: String, body: [String: Any], retries: Int,
                          completion: @escaping (Data?, URLResponse?, Error?) -> Void) {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let successful = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
            if !successful && retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                    self?.postJSON(path: path, body: body, retries: retries - 1, completion: completion)
                }
            } else {
                completion(data, response, error)
            }
        }.resume()
    }

    private func getJSON(path: String, completion: @escaping ([String: Any]?) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { completion(nil); return }
        URLSession.shared.dataTask(with: url) { data, response, _ in
            let value = (response as? HTTPURLResponse)?.statusCode == 200
                ? (try? JSONSerialization.jsonObject(with: data ?? Data())) as? [String: Any] : nil
            completion(value)
        }.resume()
    }

    private func waitForBackendExit(attempt: Int, completion: @escaping () -> Void) {
        guard let process = backend, process.isRunning else { backend = nil; completion(); return }
        guard attempt < 40 else { process.terminate(); DispatchQueue.main.asyncAfter(deadline: .now() + 1) { completion() }; return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.waitForBackendExit(attempt: attempt + 1, completion: completion) }
    }

    @objc private func openDashboardButton(_ sender: NSButton) { openDashboardInChrome() }

    private func openDashboardInChrome() {
        let dashboardURL = URL(string: "http://localhost:\(port)/")!
        guard let chromeURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") else {
            statusLabel.stringValue = "Scraping is ON · Google Chrome is not installed"
            return
        }
        NSWorkspace.shared.open([dashboardURL], withApplicationAt: chromeURL, configuration: NSWorkspace.OpenConfiguration()) { [weak self] _, error in
            DispatchQueue.main.async {
                self?.statusLabel.stringValue = error == nil ? "Scraping is ON · dashboard open in Chrome" : "Scraping is ON · could not open Chrome"
            }
        }
    }

    private func refreshState() {
        guard backend?.isRunning == true else { return }
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/state") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, response, error in
            guard let self = self, error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
                  let data = data,
                  let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            DispatchQueue.main.async {
                let enabled = result["enabled"] as? Bool ?? false
                self.setScrapingButton(on: enabled)
                self.isScanning = result["scanning"] as? Bool ?? false
                self.refreshSeconds = max(1, result["refresh_seconds"] as? Double ?? 2)
                self.lastUpdate = self.parseDate(result["last_update"] as? String)
                if let wallet = result["wallet_settings"] as? [String: Any],
                   let markets = wallet["markets"] as? [String: [String: Any]] {
                    if let mainBalance = wallet["main_balance"] as? Double {
                        self.walletTotalBalance = mainBalance
                    }
                    self.walletReservedCapital = wallet["wallet_reserved_total"] as? Double ?? 0
                    for (name, controls) in self.walletMarketControls {
                        let market = markets[name] ?? [:]
                        if let allocation = market["wallet_balance"] as? Double {
                            controls.allocation.stringValue = String(allocation)
                        }
                        if let required = market["required_cap"] as? Double, required > 0 {
                            controls.cap.stringValue = String(format: "%.2f", required)
                        }
                        let step = market["strike_step"] as? Double ?? 50
                        let stepLabel = step.rounded() == step ? String(Int(step)) : String(format: "%.2f", step)
                        controls.strategies["alpha"]?.enabled.title = "Alpha · 0 / 0"
                        controls.strategies["beta"]?.enabled.title = "Beta · −\(stepLabel) / −\(stepLabel)"
                        controls.strategies["gamma"]?.enabled.title = "Gamma · 0 / −\(stepLabel)"
                        let values = market["strategy_requirements"] as? [String: Double] ?? [:]
                        if let alpha = values["alpha"], let beta = values["beta"], let gamma = values["gamma"] {
                            controls.requirements.stringValue = "Alpha ₹\(Int(alpha.rounded())) · Beta ₹\(Int(beta.rounded())) · Gamma ₹\(Int(gamma.rounded())) (1 lot each)"
                        } else {
                            controls.requirements.stringValue = "Enable this market and live scanning to calculate Alpha / Beta / Gamma requirements"
                        }
                    }
                    self.updateWalletMainBalanceDisplay()
                }
                if let workloads = result["workloads"] as? [String: Any] {
                    let sections = workloads["sections"] as? [String: Bool] ?? [:]
                    let instruments = workloads["instruments"] as? [String: Bool] ?? [:]
                    self.hasActiveFeed = (sections["terminal"] == true || sections["pnl"] == true) && instruments.values.contains(true)
                }
                if let entry = result["midpoint_entry"] as? [String: Any], entry["active"] as? Bool == true,
                   self.alertSwitch.state == .on {
                    let key = entry["key"] as? String ?? "active"
                    let market = entry["market"] as? String ?? "market"
                    self.alertStatusLabel.stringValue = "Midpoint entry zone reached · \(market)"
                    self.alertStatusLabel.textColor = .systemYellow
                    if key != self.activeAlertKey { self.activeAlertKey = key; self.startAlertSound() }
                } else {
                    self.activeAlertKey = ""
                    self.alertStatusLabel.stringValue = self.alertSwitch.state == .on ? "Midpoint alert: watching live prices" : "Midpoint alerts are off"
                    self.alertStatusLabel.textColor = .secondaryLabelColor
                    self.stopAlertSound()
                }
                if enabled {
                    self.statusLabel.stringValue = self.isScanning ? "Scraping is ON · updating prices now" : "Scraping is ON · backend is live"
                } else {
                    self.statusLabel.stringValue = "Scraping is OFF · backend is ready"
                    self.stopAlertSound()
                }
                self.updateCountdown()
            }
        }.resume()
    }

    private func parseDate(_ value: String?) -> Date? {
        guard let value = value else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

    private func updateCountdown() {
        guard scrapingIsOn else { countdownLabel?.stringValue = "Price updates are paused"; return }
        guard hasActiveFeed else { countdownLabel?.stringValue = "Turn on a section and market to fetch prices"; return }
        if isScanning { countdownLabel?.stringValue = "Updating prices now…"; return }
        guard let lastUpdate = lastUpdate else { countdownLabel?.stringValue = "Waiting for the first price update…"; return }
        let remaining = max(0, Int(ceil(refreshSeconds - Date().timeIntervalSince(lastUpdate))))
        countdownLabel?.stringValue = remaining == 0 ? "Updating prices now…" : "Updating prices in \(remaining) sec"
    }

    private func startAlertSound() {
        guard alertSwitch.state == .on else { return }
        stopAlertSound()
        playSelectedSound()
        alertSoundTimer = Timer.scheduledTimer(withTimeInterval: 1.25, repeats: true) { [weak self] _ in self?.playSelectedSound() }
    }

    private func stopAlertSound() {
        alertSoundTimer?.invalidate()
        alertSoundTimer = nil
    }

    private func playSelectedSound() {
        let names = ["Glass", "Tink", "Sosumi", "Pop"]
        let index = min(max(soundPicker.indexOfSelectedItem, 0), names.count - 1)
        NSSound(named: NSSound.Name(names[index]))?.play()
    }

    private func showError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "TradeX could not start its backend"
        alert.informativeText = message
        alert.alertStyle = .critical
        alert.runModal()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        stateTimer?.invalidate()
        countdownTimer?.invalidate()
        stopAlertSound()
        if let process = backend, process.isRunning { process.terminate() }
        return .terminateNow
    }
}
