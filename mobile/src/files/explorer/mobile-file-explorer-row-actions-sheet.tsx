import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Copy, CopyPlus, Edit3, FilePlus2, FolderPlus, Share, Trash2 } from 'lucide-react-native'
import { BottomDrawer } from '../../components/bottom-drawer/BottomDrawer'
import { useDraftRenameSheet } from '../../components/rename/use-draft-rename-sheet'
import {
  ActionSheetContent,
  type ActionSheetAction
} from '../../components/sheets/ActionSheetModal'
import { ConfirmContent } from '../../components/sheets/ConfirmModal'
import { TextInputSheetContent } from '../../components/sheets/TextInputModal'
import { useHostDisplay } from '../../host-descriptors/use-host-display'
import { useHostProfile } from '../../host-catalog/use-host-profile'
import { useMobileTranslation } from '../../i18n/use-mobile-translation'
import { useClipboardWriter } from '../../platform/clipboard/clipboard'
import { triggerError, triggerSuccess } from '../../platform/haptics/haptics'
import {
  useHostMutation,
  type HostMutationHandle,
  type HostMutationPhase
} from '../../query/host-mutation'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import type { TreeNode } from './file-tree'
import {
  childPathOf,
  duplicateExplorerFile,
  explorerCopy,
  explorerCreate,
  explorerDelete,
  explorerRename,
  parentPathOf,
  type CreateVars,
  type ExplorerTarget,
  type RenameVars
} from './mobile-file-explorer-mutations'
import { useMobileFileExplorerShare } from './use-mobile-file-explorer-share'

type CreateKind = 'file' | 'folder'

type SheetView =
  | { kind: 'menu'; node: TreeNode }
  | { kind: 'create'; parent: string; type: CreateKind }
  | { kind: 'rename'; node: TreeNode }
  | { kind: 'delete'; node: TreeNode }

type ExplorerWrites = {
  hostId: string
  client: RpcClient | null
  target: ExplorerTarget
  /** The host takes these writes from a phone; older hosts get the copy actions only. */
  canMutate: boolean
  /** `shown`: its sheet is still up, so the user still waits on it (a new file then opens). */
  onCreated: (relativePath: string, kind: CreateKind, shown: boolean) => void
  onMoved: (from: string, to: string) => void
  onRemoved: (relativePath: string) => void
  showToast: (message: string) => void
}

/** Which row's actions are open, the root's New File/New Folder, and the one drawer that shows them. */
export function useMobileFileExplorerRowActions(writes: ExplorerWrites) {
  const t = useMobileTranslation()
  const { hostId, client, target, canMutate, onRemoved, showToast } = writes
  // Held with the workspace it was opened for, so a sheet never writes into the next workspace shown.
  const scope = JSON.stringify([hostId, target])
  const [opened, setOpened] = useState<{ scope: string; view: SheetView } | null>(null)
  const view = opened?.scope === scope ? opened.view : null
  const sharing = useMobileFileExplorerShare(target.worktree, showToast)
  const close = () => {
    sharing?.cancel()
    setOpened(null)
  }
  // Another action from the menu abandons a Share still downloading, so it can't close the newer sheet.
  const open = (next: SheetView) => {
    sharing?.cancel()
    setOpened({ scope, view: next })
  }
  const host = { hostId, client }
  // Every write lives as long as the explorer, so a lost reply is still settled after its sheet closes.
  const copy = useHostMutation(explorerCopy, host)
  const remove = useHostMutation(explorerDelete, host)
  const create = useHostMutation(explorerCreate, host)
  const rename = useHostMutation(explorerRename, host)

  const duplicate = (node: TreeNode) => {
    close()
    if (!client) {
      return
    }
    void duplicateExplorerFile(client, (vars) => copy.mutate(vars), target, node).then(
      () => triggerSuccess(),
      (error: unknown) => {
        triggerError()
        showToast(
          t(
            'files.fileExplorerRowActions.duplicateFailed',
            "Couldn't duplicate {{name}}. {{reason}}",
            {
              name: node.name,
              reason: error instanceof Error ? error.message : ''
            }
          ).trim()
        )
      }
    )
  }

  const deleteNode = (node: TreeNode) => {
    close()
    const isDirectory = node.kind === 'directory'
    void remove.mutate({ target, relativePath: node.relativePath, isDirectory }).then(
      () => {
        triggerSuccess()
        onRemoved(node.relativePath)
      },
      (error: unknown) => {
        triggerError()
        showToast(
          t('files.fileExplorerRowActions.deleteFailed', "Couldn't delete {{name}}. {{reason}}", {
            name: node.name,
            reason: error instanceof Error ? error.message : ''
          }).trim()
        )
      }
    )
  }

  let content: ReactNode = null
  if (view?.kind === 'menu') {
    content = (
      <RowActionsMenu
        node={view.node}
        canMutate={canMutate}
        blockedOffline={copy.blockedOffline}
        share={
          sharing && view.node.kind !== 'directory'
            ? {
                loading: sharing.sharing === view.node.relativePath,
                onPress: () => sharing.share(view.node, () => setOpened(null))
              }
            : null
        }
        onOpen={open}
        onDuplicate={duplicate}
        onClose={close}
      />
    )
  } else if (view?.kind === 'create' || view?.kind === 'rename') {
    content = (
      <NameSheet view={view} writes={writes} create={create} rename={rename} onClose={close} />
    )
  } else if (view?.kind === 'delete') {
    const { node } = view
    content = (
      <ConfirmContent
        title={t('files.fileExplorerRowActions.deleteTitle', 'Delete {{name}}?', {
          name: node.name
        })}
        message={
          node.kind === 'directory'
            ? t(
                'files.fileExplorerRowActions.deleteFolderDetail',
                'This permanently deletes the folder and its contents. This cannot be undone.'
              )
            : t(
                'files.fileExplorerRowActions.deleteFileDetail',
                'This permanently deletes the file. This cannot be undone.'
              )
        }
        confirmLabel={t('common.delete', 'Delete')}
        destructive
        onCancel={close}
        onConfirm={() => deleteNode(node)}
      />
    )
  }

  return {
    openRowActions: (node: TreeNode) => open({ kind: 'menu', node }),
    /** Null when the host takes no writes from a phone. */
    openCreate: canMutate
      ? (type: CreateKind, parent: string) => open({ kind: 'create', parent, type })
      : null,
    rowActionsSheet: (
      <BottomDrawer visible={view != null} onClose={close}>
        {content}
      </BottomDrawer>
    )
  }
}

/** A long-pressed row's actions, named like the desktop File Explorer menu. */
function RowActionsMenu({
  node,
  canMutate,
  blockedOffline,
  share,
  onOpen,
  onDuplicate,
  onClose
}: {
  node: TreeNode
  canMutate: boolean
  blockedOffline: boolean
  /** Null for folders and on shells that can't share. */
  share: { loading: boolean; onPress: () => void } | null
  onOpen: (view: SheetView) => void
  onDuplicate: (node: TreeNode) => void
  onClose: () => void
}) {
  const t = useMobileTranslation()
  const clipboard = useClipboardWriter()
  const isDirectory = node.kind === 'directory'
  const copyAction = (id: string, label: string, text: string): ActionSheetAction => ({
    id,
    group: 'copy',
    label,
    icon: Copy,
    onPress: () => {
      onClose()
      void clipboard.writeText(text).then(triggerSuccess, triggerError)
    }
  })
  const writes: ActionSheetAction[] = !canMutate
    ? []
    : [
        ...(isDirectory
          ? [
              {
                id: 'newFile',
                group: 'new',
                label: t('files.fileExplorerRowActions.newFile', 'New File'),
                icon: FilePlus2,
                onPress: () => onOpen({ kind: 'create', parent: node.relativePath, type: 'file' })
              },
              {
                id: 'newFolder',
                group: 'new',
                label: t('files.fileExplorerRowActions.newFolder', 'New Folder'),
                icon: FolderPlus,
                onPress: () => onOpen({ kind: 'create', parent: node.relativePath, type: 'folder' })
              }
            ]
          : []),
        {
          id: 'rename',
          group: 'change',
          label: t('files.fileExplorerRowActions.rename', 'Rename'),
          icon: Edit3,
          onPress: () => onOpen({ kind: 'rename', node })
        },
        // Desktop duplicates files only.
        ...(isDirectory
          ? []
          : [
              {
                id: 'duplicate',
                group: 'change',
                label: t('files.fileExplorerRowActions.duplicate', 'Duplicate'),
                icon: CopyPlus,
                disabled: blockedOffline,
                onPress: () => onDuplicate(node)
              }
            ])
      ]
  const actions: ActionSheetAction[] = [
    ...(share
      ? [
          {
            id: 'share',
            group: 'share',
            label: t('files.fileExplorerRowActions.share', 'Share'),
            icon: Share,
            loading: share.loading,
            onPress: share.onPress
          }
        ]
      : []),
    ...writes,
    copyAction('copyName', t('files.fileExplorerRowActions.copyName', 'Copy Name'), node.name),
    copyAction(
      'copyRelativePath',
      t('files.fileExplorerRowActions.copyRelativePath', 'Copy Relative Path'),
      node.relativePath
    ),
    ...(canMutate
      ? [
          {
            id: 'delete',
            group: 'delete',
            label: t('common.delete', 'Delete'),
            icon: Trash2,
            destructive: true,
            onPress: () => onOpen({ kind: 'delete', node })
          }
        ]
      : [])
  ]
  return <ActionSheetContent title={node.name} actions={actions} />
}

/** New File, New Folder and Rename: one name field over a draft-mode write that keeps the text while offline. */
function NameSheet({
  view,
  writes,
  create,
  rename,
  onClose
}: {
  view: Extract<SheetView, { kind: 'create' } | { kind: 'rename' }>
  writes: ExplorerWrites
  create: HostMutationHandle<CreateVars, void>
  rename: HostMutationHandle<RenameVars, void>
  onClose: () => void
}) {
  const t = useMobileTranslation()
  const { hostId, target, onCreated, onMoved } = writes
  const hostName = useHostDisplay(useHostProfile(hostId)).title
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const renaming = view.kind === 'rename' ? view.node : null
  const parent = renaming
    ? parentPathOf(renaming.relativePath)
    : view.kind === 'create'
      ? view.parent
      : ''
  const type = view.kind === 'create' ? view.type : null
  const sheet = useDraftRenameSheet({
    draftKey: JSON.stringify([
      'files-name',
      hostId,
      target,
      renaming ? renaming.relativePath : `${parent}/`,
      type
    ]),
    currentName: renaming?.name ?? '',
    blockedOffline: (renaming ? rename : create).blockedOffline,
    hostName,
    failureMessage: (reason) =>
      renaming
        ? t('files.fileExplorerRowActions.renameFailed', "Couldn't rename {{name}}. {{reason}}", {
            name: renaming.name,
            reason
          })
        : type === 'folder'
          ? t(
              'files.fileExplorerRowActions.newFolderFailed',
              "Couldn't create the folder. {{reason}}",
              {
                reason
              }
            )
          : t(
              'files.fileExplorerRowActions.newFileFailed',
              "Couldn't create the file. {{reason}}",
              {
                reason
              }
            ),
    rename: async (name: string, onPhase: (phase: HostMutationPhase) => void) => {
      const relativePath = childPathOf(parent, name)
      if (renaming) {
        await rename.mutate({ target, from: renaming.relativePath, to: relativePath }, { onPhase })
        onMoved(renaming.relativePath, relativePath)
      } else if (type) {
        await create.mutate({ target, parent, name, kind: type }, { onPhase })
        onCreated(relativePath, type, mounted.current)
      }
      triggerSuccess()
    },
    onRenamed: onClose
  })

  const title = renaming
    ? t('files.fileExplorerRowActions.rename', 'Rename')
    : type === 'folder'
      ? t('files.fileExplorerRowActions.newFolder', 'New Folder')
      : t('files.fileExplorerRowActions.newFile', 'New File')
  return (
    <TextInputSheetContent
      title={title}
      // Where the new entry goes, or what is being renamed.
      subtitle={renaming ? renaming.relativePath : parent || undefined}
      placeholder={
        type === 'folder'
          ? t('files.fileExplorerRowActions.folderName', 'Folder name')
          : t('files.fileExplorerRowActions.fileName', 'File name')
      }
      selectTextOnFocus={renaming != null}
      {...sheet.sheetProps}
      submitLabel={
        sheet.sheetProps.submitLabel ??
        (renaming ? undefined : t('files.fileExplorerRowActions.create', 'Create'))
      }
      onSubmit={(name) =>
        // An unchanged name is no rename, as on desktop.
        renaming && name === renaming.name ? onClose() : void sheet.submit(name)
      }
      onCancel={onClose}
    />
  )
}
